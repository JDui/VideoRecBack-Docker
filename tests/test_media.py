import asyncio
import os
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app import media
from app.media import (
    HlsJob,
    STREAM_QUALITIES,
    _HLS_JOBS,
    build_hls_command,
    cleanup_stream_cache,
    generate_stream_cache,
    hls_cache_dir,
    hls_job_key,
    parse_range,
    record_hls_heartbeat,
    resolve_hls_playlist,
    resolve_stream_path,
    stop_hls_transcode,
)
from app.transcode_color import TranscodeColor


@pytest.fixture(autouse=True)
def sdr_fixture_metadata(monkeypatch):
    monkeypatch.setattr(media, "get_transcode_color", lambda source: TranscodeColor())
    # Unit tests control encoder lifetimes and must not leave a watchdog
    # scanning temporary directories after pytest has removed them.
    monkeypatch.setattr(media, "ensure_hls_watchdog", lambda: None)
    monkeypatch.setattr(media, "_HLS_RECENT", {})
    monkeypatch.setattr(media, "_HLS_CLEANUP_REQUESTS", {})


def test_parse_range_open_ended():
    assert parse_range("bytes=10-", 100) == (10, 99)


def test_parse_range_suffix():
    assert parse_range("bytes=-20", 100) == (80, 99)


def test_parse_range_clamps_end():
    assert parse_range("bytes=10-120", 100) == (10, 99)


def test_range_response_returns_small_first_chunk_then_full_range(tmp_path):
    source = tmp_path / "video.mp4"
    data = bytes(range(256)) * 1300
    source.write_bytes(data)
    response = media.build_range_response(SimpleNamespace(headers={"range": "bytes=8-310007"}), source)

    async def collect():
        return [chunk async for chunk in response.body_iterator]

    chunks = asyncio.run(collect())
    assert response.status_code == 206
    assert response.headers["content-range"] == f"bytes 8-310007/{len(data)}"
    assert response.headers["content-length"] == "310000"
    assert [len(chunk) for chunk in chunks[:2]] == [32 * 1024, 256 * 1024]
    assert b"".join(chunks) == data[8:310008]


def test_generate_stream_cache_uses_expected_low_quality_command(monkeypatch, tmp_path):
    source = tmp_path / "input.mp4"
    output = tmp_path / "output.mp4"
    source.write_bytes(b"source")
    commands = []

    def run(command, **kwargs):
        commands.append(command)
        Path(command[-1]).write_bytes(b"cache")
        return SimpleNamespace(returncode=0, stderr="")

    monkeypatch.setattr("app.media.subprocess.run", run)

    generate_stream_cache(source, output, quality=STREAM_QUALITIES["low"])

    command = commands[0]
    assert "-b:v" in command
    assert command[command.index("-b:v") + 1] == "3M"
    assert "-vf" in command
    assert "min(1920,iw)" in command[command.index("-vf") + 1]
    assert "min(1080,ih)" in command[command.index("-vf") + 1]
    assert output.exists()


def test_ultra_quality_preserves_source_resolution_without_cap(tmp_path):
    source = tmp_path / "input.mp4"
    output_dir = tmp_path / "hls"
    command = build_hls_command(source, output_dir, STREAM_QUALITIES["ultra"], 0)

    assert "-b:v" in command
    assert command[command.index("-b:v") + 1] == "8M"
    assert "-vf" in command
    assert "trunc(iw/2)*2" in command[command.index("-vf") + 1]
    assert "min(" not in command[command.index("-vf") + 1]


def test_resolve_stream_path_generates_high_quality_cache(monkeypatch, tmp_path):
    data_dir = tmp_path / "data"
    source = tmp_path / "video.mp4"
    source.write_bytes(b"source")
    video = {"id": 7, "path": str(source)}

    def generate(source_path, output_path, quality):
        output_path.write_bytes(f"{quality.height}".encode())

    monkeypatch.setattr("app.media.generate_stream_cache", generate)

    output = resolve_stream_path(video, data_dir, "high")

    assert output.name.startswith("stream-7-high-")
    assert output.read_bytes() == b"720"


def test_build_hls_command_starts_at_requested_time(tmp_path):
    source = tmp_path / "input.mp4"
    output_dir = tmp_path / "hls"
    command = build_hls_command(source, output_dir, STREAM_QUALITIES["high"], 12.345)

    assert "-ss" in command
    assert command[command.index("-ss") + 1] == "12.345"
    assert "-f" in command
    assert command[command.index("-f") + 1] == "hls"
    assert "-hls_time" in command
    assert command[command.index("-hls_time") + 1] == "2"
    assert "-hls_playlist_type" in command
    assert command[command.index("-hls_playlist_type") + 1] == "event"
    assert "-hls_flags" in command
    assert "independent_segments" in command[command.index("-hls_flags") + 1]
    assert "-g" in command
    assert command[command.index("-g") + 1] == "60"
    assert command[command.index("-force_key_frames") + 1] == "expr:gte(t,n_forced*2)"
    assert str(output_dir / "segment-%05d.ts") in command


def test_build_hls_command_can_use_fast_encoder_profiles(tmp_path):
    source = tmp_path / "input.mp4"
    output_dir = tmp_path / "hls"

    qsv = build_hls_command(source, output_dir, STREAM_QUALITIES["high"], 0, "h264_qsv")
    vaapi = build_hls_command(source, output_dir, STREAM_QUALITIES["high"], 0, "h264_vaapi")
    cpu = build_hls_command(source, output_dir, STREAM_QUALITIES["high"], 0, "libx264_ultrafast")

    assert qsv[qsv.index("-c:v") + 1] == "h264_qsv"
    assert vaapi[vaapi.index("-c:v") + 1] == "h264_vaapi"
    assert "-vaapi_device" in vaapi
    assert cpu[cpu.index("-preset") + 1] == "ultrafast"


def test_resolve_hls_playlist_waits_for_first_segment(monkeypatch, tmp_path):
    data_dir = tmp_path / "data"
    source = tmp_path / "video.mp4"
    source.write_bytes(b"source")
    video = {"id": 7, "path": str(source)}

    def start_hls(source_path, output_dir, quality, start_at, encoder="libx264_ultrafast", **kwargs):
        output_dir.mkdir(parents=True)
        segment = output_dir / "segment-00000.ts"
        segment.write_bytes(b"segment")
        (output_dir / "index.m3u8").write_text(
            "#EXTM3U\n#EXTINF:2.0,\nsegment-00000.ts\n#EXT-X-ENDLIST\n",
            encoding="utf-8",
        )

    monkeypatch.setattr("app.media.start_hls_transcode", start_hls)

    playlist = resolve_hls_playlist(video, data_dir, "low", start_ms=12_345, timeout=0.1)

    assert playlist.name == "index.m3u8"
    assert playlist.parent.name.startswith("hls-7-low-12345-")


def test_new_seek_retires_previous_job_without_waiting_for_cleanup(monkeypatch, tmp_path):
    source = tmp_path / "video.mp4"
    source.write_bytes(b"source")
    video = {"id": 7, "path": str(source)}
    previous = hls_cache_dir(video, source, tmp_path, "high", 0)
    job = HlsJob(SimpleNamespace(poll=lambda: None), 0)
    monkeypatch.setattr(media, "_HLS_JOBS", {str(previous): job})
    monkeypatch.setattr(media, "_HLS_WATCHDOG_WAKE", threading.Event())
    monkeypatch.setattr(media, "cleanup_stream_cache", lambda *_: pytest.fail("cleanup blocked a seek"))

    def start(command, *, cwd, **kwargs):
        (cwd / "segment-00000.ts").write_bytes(b"first")
        (cwd / "index.m3u8").write_text("#EXTM3U\n#EXTINF:2,\nsegment-00000.ts\n")
        return SimpleNamespace(poll=lambda: None)

    monkeypatch.setattr(media.subprocess, "Popen", start)
    current = resolve_hls_playlist(video, tmp_path, "high", start_ms=2000, timeout=0.1)
    assert current.is_file()
    assert job.retiring and media._HLS_WATCHDOG_WAKE.is_set()
    assert media._HLS_CLEANUP_REQUESTS == {tmp_path / "cache": 4096}
    with pytest.raises(HTTPException) as stopped:
        media.wait_for_hls_playlist(previous / "index.m3u8", previous, timeout=0.1)
    assert stopped.value.status_code == 409


def test_resolve_hls_playlist_rebuilds_orphaned_partial_playlist(monkeypatch, tmp_path):
    data_dir = tmp_path / "data"
    source = tmp_path / "video.mp4"
    source.write_bytes(b"source")
    video = {"id": 7, "path": str(source)}
    existing = hls_cache_dir(
        video,
        source,
        data_dir,
        "low",
        12_345,
        "libx264_ultrafast",
    )
    existing.mkdir(parents=True)
    (existing / "segment-00000.ts").write_bytes(b"old")
    (existing / "index.m3u8").write_text("#EXTM3U\n#EXTINF:2.0,\nsegment-00000.ts\n", encoding="utf-8")
    calls = []

    def start_hls(source_path, output_dir, quality, start_at, encoder="libx264_ultrafast", **kwargs):
        calls.append(output_dir)
        segment = output_dir / "segment-00000.ts"
        segment.write_bytes(b"new")
        (output_dir / "index.m3u8").write_text(
            "#EXTM3U\n#EXTINF:2.0,\nsegment-00000.ts\n#EXT-X-ENDLIST\n",
            encoding="utf-8",
        )

    monkeypatch.setattr("app.media.start_hls_transcode", start_hls)

    playlist = resolve_hls_playlist(video, data_dir, "low", start_ms=12_345, timeout=0.1)

    assert calls == [existing]
    assert (playlist.parent / "segment-00000.ts").read_bytes() == b"new"


def test_cleanup_stream_cache_uses_rolling_size_limit(tmp_path):
    cache_dir = tmp_path / "cache"
    stream_dir = cache_dir / "streams"
    stream_dir.mkdir(parents=True)
    old_file = stream_dir / "stream-1-low-old.mp4"
    new_file = stream_dir / "stream-1-low-new.mp4"
    old_hls_dir = stream_dir / "hls-1-low-old"
    old_file.write_bytes(b"old")
    new_file.write_bytes(b"new")
    old_hls_dir.mkdir()
    (old_hls_dir / "segment-00000.ts").write_bytes(b"segment")
    now = 2_000_000.0
    old_mtime = now - 300
    new_mtime = now - 60
    old_file.touch()
    new_file.touch()
    old_hls_dir.touch()
    os.utime(old_file, (old_mtime, old_mtime))
    os.utime(new_file, (new_mtime, new_mtime))
    os.utime(old_hls_dir, (old_mtime, old_mtime))

    deleted = cleanup_stream_cache(cache_dir, 256, now=now)
    second_deleted = cleanup_stream_cache(cache_dir, 256, now=now + 60)

    assert deleted == 0
    assert second_deleted == 0
    assert old_file.exists()
    assert old_hls_dir.exists()
    assert new_file.exists()

    old_file.write_bytes(b"x" * (260 * 1024 * 1024))
    deleted = cleanup_stream_cache(cache_dir, 256, now=now + 120)
    assert deleted >= 1
    assert not old_file.exists()


def test_hls_heartbeat_and_stop_control_running_job(tmp_path):
    source = tmp_path / "video.mp4"
    source.write_bytes(b"source")
    data_dir = tmp_path / "data"
    video = {"id": 7, "path": str(source)}

    class Process:
        def __init__(self):
            self.terminated = False

        def poll(self):
            return None if not self.terminated else 0

        def terminate(self):
            self.terminated = True

        def wait(self, timeout=None):
            return 0

        def kill(self):
            self.terminated = True

    key = hls_job_key(video, data_dir, "low", 12345, "libx264_ultrafast")
    process = Process()
    _HLS_JOBS[key] = HlsJob(process, 1.0)

    record_hls_heartbeat(video, data_dir, "low", 12345, "libx264_ultrafast")
    assert _HLS_JOBS[key].last_seen > 1.0

    stop_hls_transcode(video, data_dir, "low", 12345, "libx264_ultrafast")
    assert key not in _HLS_JOBS
    assert process.terminated is True
