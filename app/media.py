from __future__ import annotations

import hashlib
import logging
import mimetypes
import os
import re
import stat
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from fastapi import HTTPException, Request, status
from fastapi.responses import StreamingResponse
from starlette.background import BackgroundTask

from app.thumbnails import VideoToolError
from app.transcode_color import TranscodeColor, transcode_color


LOGGER = logging.getLogger(__name__)


def get_transcode_color(source: Path) -> TranscodeColor:
    try:
        return transcode_color(source)
    except (VideoToolError, OSError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


def build_range_response(request: Request, path: Path, media_type: str | None = None) -> StreamingResponse:
    try:
        handle = path.open("rb")
    except (FileNotFoundError, NotADirectoryError, IsADirectoryError) as exc:
        raise HTTPException(status_code=404, detail="Video file is missing") from exc
    try:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise HTTPException(status_code=404, detail="Video file is missing")
        file_size = info.st_size
        range_header = request.headers.get("range")
        start, end = parse_range(range_header, file_size) if range_header else (0, file_size - 1)
        headers = {
            "Accept-Ranges": "bytes",
            "Content-Length": str(end - start + 1),
            "X-Accel-Buffering": "no",
        }
        if range_header:
            headers["Content-Range"] = f"bytes {start}-{end}/{file_size}"
        return StreamingResponse(
            iter_file(handle, start, end),
            media_type=media_type or mimetypes.guess_type(path.name)[0] or "application/octet-stream",
            headers=headers, status_code=206 if range_header else 200,
            background=BackgroundTask(handle.close),
        )
    except BaseException:
        handle.close()
        raise


def parse_range(header: str, file_size: int) -> tuple[int, int]:
    unit, _, range_value = header.partition("=")
    if unit.strip().lower() != "bytes" or not range_value:
        raise HTTPException(status_code=status.HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE)

    start_text, _, end_text = range_value.partition("-")
    if not start_text and not end_text:
        raise HTTPException(status_code=status.HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE)

    try:
        if start_text:
            start = int(start_text)
            end = int(end_text) if end_text else file_size - 1
        else:
            suffix = int(end_text)
            start = max(0, file_size - suffix)
            end = file_size - 1
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE) from exc

    if start >= file_size or end < start:
        raise HTTPException(status_code=status.HTTP_416_REQUESTED_RANGE_NOT_SATISFIABLE)
    return start, min(end, file_size - 1)


def iter_file(handle, start: int, end: int):
    with handle:
        handle.seek(start)
        remaining = end - start + 1
        # Return the first bytes of a fresh range promptly, then amortize the
        # thread-pool dispatch for subsequent reads of the same stream.
        chunk_size = 32 * 1024
        while remaining > 0:
            chunk = handle.read(min(chunk_size, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk
            chunk_size = 256 * 1024


@dataclass(frozen=True, slots=True)
class StreamQuality:
    height: int | None
    width: int | None
    bitrate: str
    audio_bitrate: str
    segment_seconds: int = 2


@dataclass(frozen=True, slots=True)
class EncoderProfile:
    codec: str
    preset: str | None = None
    hardware_device: str | None = None


STREAM_QUALITIES = {
    "ultra": StreamQuality(height=None, width=None, bitrate="8M", audio_bitrate="192k"),
    "low": StreamQuality(height=1080, width=1920, bitrate="3M", audio_bitrate="160k"),
    "high": StreamQuality(height=720, width=1280, bitrate="1M", audio_bitrate="96k"),
}
ENCODER_PROFILES = {
    "h264_qsv": EncoderProfile(codec="h264_qsv", preset="veryfast"),
    "h264_vaapi": EncoderProfile(codec="h264_vaapi", preset=None, hardware_device="/dev/dri/renderD128"),
    "libx264_ultrafast": EncoderProfile(codec="libx264", preset="ultrafast"),
    "libx264_veryfast": EncoderProfile(codec="libx264", preset="veryfast"),
}
HLS_READY_TIMEOUT_SECONDS = 75.0
HLS_IDLE_TIMEOUT_SECONDS = 90.0


@dataclass(slots=True)
class HlsJob:
    process: subprocess.Popen
    last_seen: float
    retiring: bool = False


_HLS_JOBS: dict[str, HlsJob] = {}
_HLS_JOBS_LOCK = threading.Lock()
_HLS_WATCHDOG_STARTED = False
_HLS_WATCHDOG_WAKE = threading.Event()
_HLS_CLEANUP_REQUESTS: dict[Path, int] = {}
_HLS_RECENT: dict[str, float] = {}
_HLS_PATH_LOCKS = [threading.Lock() for _ in range(64)]
_STREAM_CACHE_LOCKS = [threading.Lock() for _ in range(32)]


def _hls_path_lock(key: str):
    # Starting, stopping and evicting one offset must not race each other.
    return _HLS_PATH_LOCKS[hash(key) % len(_HLS_PATH_LOCKS)]


def _video_file_info(source: Path) -> os.stat_result:
    try:
        info = source.stat()
    except (FileNotFoundError, NotADirectoryError) as exc:
        raise HTTPException(status_code=404, detail="Video file is missing") from exc
    if not stat.S_ISREG(info.st_mode):
        raise HTTPException(status_code=404, detail="Video file is missing")
    return info


def resolve_stream_path(video, data_dir: Path, quality: str) -> Path:
    if quality == "original":
        return Path(video["path"])
    if quality not in STREAM_QUALITIES:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid stream quality")

    source = Path(video["path"])
    output = stream_cache_path(video, source, data_dir, quality)
    lock_index = int(hashlib.sha1(str(output).encode()).hexdigest(), 16) % len(_STREAM_CACHE_LOCKS)
    lock = _STREAM_CACHE_LOCKS[lock_index]
    with lock:
        if output.exists() and output.stat().st_size > 0:
            return output
        output.parent.mkdir(parents=True, exist_ok=True)
        temp_output = output.with_suffix(".tmp.mp4")
        temp_output.unlink(missing_ok=True)
        try:
            generate_stream_cache(source, temp_output, STREAM_QUALITIES[quality])
            temp_output.replace(output)
        except (OSError, subprocess.TimeoutExpired) as exc:
            temp_output.unlink(missing_ok=True)
            raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc
    return output


def stream_cache_path(video, source: Path, data_dir: Path, quality: str) -> Path:
    info = _video_file_info(source)
    key = "|".join(
        [
            str(video["id"]),
            str(source),
            str(info.st_mtime_ns),
            str(info.st_size),
            quality,
            "stream-v3-hdr",
        ]
    )
    digest = hashlib.sha1(key.encode("utf-8")).hexdigest()[:16]
    return data_dir / "cache" / "streams" / f"stream-{video['id']}-{quality}-{digest}.mp4"


def resolve_hls_playlist(
    video,
    data_dir: Path,
    quality: str,
    start_ms: int = 0,
    encoder: str = "libx264_ultrafast",
    max_cache_mb: int = 4096,
    timeout: float = HLS_READY_TIMEOUT_SECONDS,
) -> Path:
    if quality not in STREAM_QUALITIES:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid stream quality")

    source = Path(video["path"])
    start_ms = max(0, int(start_ms))
    clean_encoder = normalize_encoder(encoder)
    output_dir = hls_cache_dir(video, source, data_dir, quality, start_ms, clean_encoder)
    color = get_transcode_color(source)
    playlist = output_dir / "index.m3u8"
    key = str(output_dir)
    ensure_hls_watchdog()
    with _hls_path_lock(key):
        if hls_playlist_ready(playlist) and (hls_job_running(key) or hls_playlist_complete(playlist)):
            touch_hls_job(key, resume=True)
            return playback_playlist(playlist, color)
        start_hls_transcode(source, output_dir, STREAM_QUALITIES[quality], start_ms / 1000, clean_encoder, color=color)
        with _HLS_JOBS_LOCK:
            _HLS_CLEANUP_REQUESTS[data_dir / "cache"] = max_cache_mb
            _HLS_RECENT[key] = time.monotonic()
            # Publish the chosen offset and retire previous jobs atomically.
            # Termination and pruning must not delay the new first segment.
            prefix = f"hls-{video['id']}-{quality}-"
            for other_key, job in _HLS_JOBS.items():
                path = Path(other_key)
                if path.parent == output_dir.parent and path.name.startswith(prefix):
                    job.retiring = other_key != key
                    if job.retiring:
                        _HLS_WATCHDOG_WAKE.set()
    return playback_playlist(wait_for_hls_playlist(playlist, output_dir, timeout), color)


def resolve_hls_segment(
    video,
    data_dir: Path,
    quality: str,
    start_ms: int,
    segment: str,
    encoder: str = "libx264_ultrafast",
) -> Path:
    if quality not in STREAM_QUALITIES:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid stream quality")
    if segment not in {"init.mp4", "stream.m3u8"} and not re.fullmatch(r"segment-\d+\.(ts|m4s)", segment):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid HLS segment")
    source = Path(video["path"])
    filename = "index.m3u8" if segment == "stream.m3u8" else segment
    path = hls_cache_dir(video, source, data_dir, quality, max(0, int(start_ms)), normalize_encoder(encoder)) / filename
    if not path.is_file():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="HLS segment is not ready")
    touch_hls_job(str(path.parent))
    return path


def hls_cache_dir(
    video,
    source: Path,
    data_dir: Path,
    quality: str,
    start_ms: int,
    encoder: str = "libx264_ultrafast",
) -> Path:
    info = _video_file_info(source)
    key = "|".join(
        [
            str(video["id"]),
            str(source),
            str(info.st_mtime_ns),
            str(info.st_size),
            quality,
            normalize_encoder(encoder),
            str(max(0, int(start_ms))),
            "hls-v4-hdr",
        ]
    )
    digest = hashlib.sha1(key.encode("utf-8")).hexdigest()[:16]
    return data_dir / "cache" / "streams" / f"hls-{video['id']}-{quality}-{max(0, int(start_ms))}-{digest}"


def start_hls_transcode(
    source: Path,
    output_dir: Path,
    quality: StreamQuality,
    start_at: float,
    encoder: str = "libx264_ultrafast",
    *, color: TranscodeColor | None = None,
) -> None:
    key = str(output_dir)
    with _HLS_JOBS_LOCK:
        job = _HLS_JOBS.get(key)
        if job and job.process.poll() is None:
            job.last_seen = time.time()
            job.retiring = False
            return

    # The caller owns this offset's lock. Do not serialize unrelated videos
    # behind directory I/O or process creation.
    cleanup_hls_dir(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)

    color = color or get_transcode_color(source)
    command = build_hls_command(source, output_dir, quality, start_at, encoder, color=color)
    process = subprocess.Popen(
        command,
        cwd=output_dir,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    with _HLS_JOBS_LOCK:
        _HLS_JOBS[key] = HlsJob(process, time.time())


def build_hls_command(
    source: Path,
    output_dir: Path,
    quality: StreamQuality,
    start_at: float,
    encoder: str = "libx264_ultrafast",
    *, color: TranscodeColor = TranscodeColor(),
) -> list[str]:
    source, output_dir = source.resolve(), output_dir.resolve()
    profile = ENCODER_PROFILES[normalize_encoder(encoder)]
    # HDR always uses the verified CPU Main10 path; H.264 hardware profiles are SDR only.
    if color.hdr:
        profile = EncoderProfile("libx265", "ultrafast" if "ultrafast" in encoder else "veryfast")
    video_filter = (
        f"scale=w='min({quality.width},iw)':h='min({quality.height},ih)':"
        "force_original_aspect_ratio=decrease:force_divisible_by=2"
        if quality.width and quality.height
        else "scale=w='trunc(iw/2)*2':h='trunc(ih/2)*2'"
    )
    pixel_format = "yuv420p10le" if color.hdr else "yuv420p"
    if color.hdr:
        # Drop dynamic metadata before resizing/re-encoding; validated static metadata
        # is explicitly restored through x265. Never attach old DV RPU to new pixels.
        video_filter += color.scale_options() + ",sidedata=mode=delete"
    command = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-ss",
        f"{max(0, start_at):.3f}",
    ]
    if profile.hardware_device and profile.codec.endswith("_vaapi"):
        command.extend(["-vaapi_device", profile.hardware_device])
        video_filter = f"{video_filter},format=nv12,hwupload"
        pixel_format = "vaapi"
    command.extend([
        "-i",
        str(source),
    ])
    command.extend([
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        "-vf",
        video_filter,
        "-c:v",
        profile.codec,
    ])
    if profile.preset:
        command.extend(["-preset", profile.preset])
    command.extend([
        "-b:v",
        quality.bitrate,
        "-maxrate",
        quality.bitrate,
        "-bufsize",
        f"{int(quality.bitrate.rstrip('M')) * 2}M",
        "-pix_fmt",
        pixel_format,
        "-force_key_frames",
        f"expr:gte(t,n_forced*{quality.segment_seconds})",
        "-g",
        str(quality.segment_seconds * 30),
        "-sc_threshold",
        "0",
        "-c:a",
        "aac",
        "-b:a",
        quality.audio_bitrate,
        "-f",
        "hls",
        "-hls_time",
        str(quality.segment_seconds),
        "-hls_playlist_type",
        "event",
        "-hls_list_size",
        "0",
        "-hls_flags",
        "independent_segments+temp_file",
        "-hls_segment_filename",
        str(output_dir / ("segment-%05d.m4s" if color.hdr else "segment-%05d.ts")),
        str(output_dir / "index.m3u8"),
    ])
    if color.hdr:
        command[-1:-1] = [
            "-profile:v", "main10", *color.ffmpeg_args(),
            "-x265-params", color.x265_params(),
            "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4",
            "-master_pl_name", "master-source.m3u8",
        ]
    return command


def playback_playlist(playlist: Path, color: TranscodeColor) -> Path:
    if not color.hdr:
        return playlist
    # FFmpeg supplies the actual codec string/level and bandwidth. Add HDR signalling
    # and use a distinct route for the media playlist to avoid recursive master loads.
    master = playlist.parent / "master-source.m3u8"
    if not master.exists():
        raise HTTPException(status_code=503, detail="HDR stream is still preparing")
    lines = master.read_text(encoding="utf-8").splitlines()
    if 'index.m3u8' not in lines or not any('CODECS="hvc1.' in line for line in lines):
        raise HTTPException(status_code=503, detail="HDR stream metadata is still preparing")
    lines = [line + f',VIDEO-RANGE={color.video_range}' if line.startswith('#EXT-X-STREAM-INF:')
             else 'stream.m3u8' if line == 'index.m3u8' else line for line in lines]
    target = playlist.parent / "hdr.m3u8"
    # The contents are immutable for this source/quality; avoid racing file rewrites.
    with _HLS_JOBS_LOCK:
        if not target.exists():
            target.write_text('\n'.join(lines) + '\n', encoding="utf-8")
    return target


def wait_for_hls_playlist(playlist: Path, output_dir: Path, timeout: float) -> Path:
    deadline = time.monotonic() + max(0.1, timeout)
    key = str(output_dir)
    delay = 0.025
    while time.monotonic() < deadline:
        with _HLS_JOBS_LOCK:
            job = _HLS_JOBS.get(key)
            running = job is not None and job.process.poll() is None
            retired = job is not None and job.retiring
        if not retired and hls_playlist_ready(playlist) and (running or hls_playlist_complete(playlist)):
            touch_hls_job(key)
            return playlist
        if retired or job is None:
            # A superseded seek must release its HTTP worker immediately.
            raise HTTPException(status_code=409, detail="HLS stream was stopped")
        if not running:
            raise HTTPException(status_code=500, detail="HLS transcode failed before producing a playable playlist")
        time.sleep(delay)
        delay = min(0.2, delay * 1.25)
    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail="HLS stream is still preparing",
    )


def normalize_encoder(encoder: str) -> str:
    return encoder if encoder in ENCODER_PROFILES else "libx264_ultrafast"


def hls_job_key(video, data_dir: Path, quality: str, start_ms: int, encoder: str) -> str:
    source = Path(video["path"])
    try:
        return str(hls_cache_dir(video, source, data_dir, quality, max(0, int(start_ms)), normalize_encoder(encoder)))
    except HTTPException as exc:
        if exc.status_code == 404:
            return ""
        raise


def record_hls_heartbeat(video, data_dir: Path, quality: str, start_ms: int, encoder: str = "libx264_ultrafast") -> None:
    key = hls_job_key(video, data_dir, quality, start_ms, encoder)
    if not key:
        return
    touch_hls_job(key)


def touch_hls_job(key: str, *, resume: bool = False) -> None:
    with _HLS_JOBS_LOCK:
        job = _HLS_JOBS.get(key)
        if resume or job or key in _HLS_RECENT:
            _HLS_RECENT[key] = time.monotonic()
        if job and job.process.poll() is None:
            if resume:
                job.retiring = False
            job.last_seen = time.time()


def hls_job_running(key: str) -> bool:
    with _HLS_JOBS_LOCK:
        job = _HLS_JOBS.get(key)
        return bool(job and job.process.poll() is None)


def stop_hls_transcode(video, data_dir: Path, quality: str, start_ms: int, encoder: str = "libx264_ultrafast") -> None:
    key = hls_job_key(video, data_dir, quality, start_ms, encoder)
    if key:
        stop_hls_job(key)


def stop_hls_job(key: str, expected: HlsJob | None = None) -> None:
    with _hls_path_lock(key):
        with _HLS_JOBS_LOCK:
            job = _HLS_JOBS.get(key)
            if not job or (expected and job is not expected):
                return
            running = job.process.poll() is None
            if expected and running and not job.retiring and time.time() - job.last_seen <= HLS_IDLE_TIMEOUT_SECONDS:
                return
            del _HLS_JOBS[key]
        path = Path(key)
        # Check before signalling the encoder. FFmpeg can also write ENDLIST
        # while terminating a partially generated stream.
        complete = hls_playlist_complete(path / "index.m3u8")
        if running:
            job.process.terminate()
            try:
                job.process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                job.process.kill()
                job.process.wait()
        if not complete:
            cleanup_hls_dir(path)


def cleanup_hls_dir(path: Path) -> None:
    if not path.exists() or not path.is_dir():
        return
    for child in path.glob("*"):
        if child.is_file():
            child.unlink(missing_ok=True)
    try:
        path.rmdir()
    except OSError:
        pass


def ensure_hls_watchdog() -> None:
    global _HLS_WATCHDOG_STARTED
    with _HLS_JOBS_LOCK:
        if _HLS_WATCHDOG_STARTED:
            return
        _HLS_WATCHDOG_STARTED = True
    thread = threading.Thread(target=hls_watchdog_loop, name="hls-watchdog", daemon=True)
    thread.start()


def hls_watchdog_loop() -> None:
    next_cleanup = 0.0
    cleanup_after_playback: dict[Path, int] = {}
    while True:
        now = time.time()
        tick = time.monotonic()
        stale: dict[str, HlsJob] = {}
        pending: dict[Path, int] = {}
        with _HLS_JOBS_LOCK:
            for key, job in _HLS_JOBS.items():
                if job.retiring or job.process.poll() is not None or now - job.last_seen > HLS_IDLE_TIMEOUT_SECONDS:
                    stale[key] = job
            for key, seen in list(_HLS_RECENT.items()):
                if tick - seen > HLS_IDLE_TIMEOUT_SECONDS:
                    del _HLS_RECENT[key]
            # The first pass avoids all active offsets, including the last one
            # watched. Enforce the limit once more when those paths go idle.
            if not _HLS_RECENT and cleanup_after_playback:
                for cache_dir, max_mb in cleanup_after_playback.items():
                    _HLS_CLEANUP_REQUESTS.setdefault(cache_dir, max_mb)
                cleanup_after_playback.clear()
            if _HLS_CLEANUP_REQUESTS and tick >= next_cleanup:
                pending = _HLS_CLEANUP_REQUESTS.copy()
                _HLS_CLEANUP_REQUESTS.clear()
                if _HLS_RECENT:
                    cleanup_after_playback.update(pending)
                next_cleanup = tick + 30
        for key, job in stale.items():
            try:
                stop_hls_job(key, job)
            except OSError:
                LOGGER.exception("Could not retire HLS job %s", key)
        for cache_dir, max_mb in pending.items():
            try:
                cleanup_stream_cache(cache_dir, max_mb)
            except OSError:
                LOGGER.exception("Could not prune stream cache %s", cache_dir)
        _HLS_WATCHDOG_WAKE.wait(1.0)
        _HLS_WATCHDOG_WAKE.clear()


def hls_playlist_ready(playlist: Path) -> bool:
    try:
        # EVENT playlists can grow to thousands of lines. Only the init map
        # and first complete segment are needed to start playback.
        with playlist.open(encoding="utf-8", errors="ignore") as lines:
            for raw in lines:
                line = raw.strip()
                if line.startswith('#EXT-X-MAP:'):
                    match = re.search(r'URI="([^"]+)"', line)
                    if not match or match.group(1) != "init.mp4" or (playlist.parent / "init.mp4").stat().st_size == 0:
                        return False
                if re.fullmatch(r"segment-\d+\.(ts|m4s)", line):
                    return (playlist.parent / line).stat().st_size > 0
    except OSError:
        return False
    return False


def hls_playlist_complete(playlist: Path) -> bool:
    try:
        # FFmpeg always appends ENDLIST last, even for a long EVENT playlist.
        with playlist.open("rb") as handle:
            size = handle.seek(0, os.SEEK_END)
            handle.seek(max(0, size - 64))
            return handle.read().rstrip().endswith(b"#EXT-X-ENDLIST")
    except OSError:
        return False


def generate_stream_cache(source: Path, output: Path, quality: StreamQuality) -> None:
    color = get_transcode_color(source)
    video_filter = (
        f"scale=w='min({quality.width},iw)':h='min({quality.height},ih)':"
        "force_original_aspect_ratio=decrease:force_divisible_by=2"
        if quality.width and quality.height
        else "scale=w='trunc(iw/2)*2':h='trunc(ih/2)*2'"
    )
    if color.hdr:
        video_filter += color.scale_options() + ",sidedata=mode=delete"
    command = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        str(source),
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        "-vf",
        video_filter,
        "-c:v",
        "libx265" if color.hdr else "libx264",
        "-preset",
        "veryfast",
        "-b:v",
        quality.bitrate,
        "-maxrate",
        quality.bitrate,
        "-bufsize",
        f"{int(quality.bitrate.rstrip('M')) * 2}M",
        "-pix_fmt",
        "yuv420p10le" if color.hdr else "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        quality.audio_bitrate,
        "-movflags",
        "+faststart",
        str(output),
    ]
    if color.hdr:
        command[-1:-1] = ["-profile:v", "main10", *color.ffmpeg_args(), "-x265-params",
                          color.x265_params()]
    result = subprocess.run(command, check=False, capture_output=True, text=True, timeout=3600)
    if result.returncode != 0:
        output.unlink(missing_ok=True)
        raise OSError(result.stderr.strip() or "ffmpeg stream transcode failed")
    if not output.exists() or output.stat().st_size == 0:
        raise OSError("ffmpeg did not create a stream cache file")


def cleanup_stream_cache(cache_dir: Path, max_cache_mb: int = 4096, now: float | None = None, force: bool = False) -> int:
    del now, force
    stream_dir = cache_dir / "streams"
    max_bytes = max(256, int(max_cache_mb)) * 1024 * 1024
    entries: list[tuple[float, int, Path]] = []
    total_size = 0
    with _HLS_JOBS_LOCK:
        active_paths = _HLS_JOBS.keys() | _HLS_RECENT.keys()
    if stream_dir.exists():
        for path in stream_dir.glob("stream-*.mp4"):
            if path.name.endswith(".tmp.mp4") or not path.is_file():
                continue
            info = path.stat()
            total_size += info.st_size
            entries.append((info.st_mtime, info.st_size, path))
        for path in stream_dir.glob("hls-*"):
            if str(path) in active_paths or path.is_symlink() or not path.is_dir():
                continue
            with os.scandir(path) as files:
                size = sum(child.stat().st_size for child in files if child.is_file(follow_symlinks=False))
            total_size += size
            entries.append((path.stat().st_mtime, size, path))

    deleted = 0
    for _mtime, size, path in sorted(entries, key=lambda item: item[0]):
        if total_size <= max_bytes:
            break
        if path.is_dir():
            key = str(path)
            with _hls_path_lock(key):
                with _HLS_JOBS_LOCK:
                    if key in _HLS_JOBS or key in _HLS_RECENT:
                        continue
                cleanup_hls_dir(path)
                if path.exists():
                    continue
        else:
            path.unlink(missing_ok=True)
        total_size -= size
        deleted += 1

    return deleted
