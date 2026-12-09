from __future__ import annotations

import asyncio
import fnmatch
import logging
import os
import tempfile
import time
from collections.abc import Callable, Iterable, Iterator
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from dataclasses import dataclass
from itertools import islice
from pathlib import Path
from typing import TypeVar

from app.config import Settings
from app.db import Database
from app.thumbnails import (
    VideoToolError, generate_preview_thumbnail, generate_scrolling_thumbnail,
    generate_thumbnail, probe_video, probe_video_geometry,
)
from app.video_types import detect_video_type

THUMBNAIL_VERSION = 9
THUMBNAIL_LAYOUT_VERSION = 8
MEDIA_VERSION = 1
LOGGER = logging.getLogger(__name__)
Task = TypeVar("Task")
Result = TypeVar("Result")


def thumbnail_worker_count() -> int:
    cpu_count = os.cpu_count() or 1
    try:
        if hasattr(os, "sched_getaffinity"):
            cpu_count = len(os.sched_getaffinity(0))
    except OSError:
        pass
    cgroup = Path("/sys/fs/cgroup")
    try:
        quota, period = (cgroup / "cpu.max").read_text().split()
    except (OSError, ValueError):
        try:
            quota = (cgroup / "cpu/cpu.cfs_quota_us").read_text().strip()
            period = (cgroup / "cpu/cpu.cfs_period_us").read_text().strip()
        except OSError:
            quota, period = "max", "0"
    if quota != "max":
        try:
            if int(quota) > 0 and int(period) > 0:
                cpu_count = min(cpu_count, int(quota) // int(period))
        except ValueError:
            pass
    return max(1, min(4, cpu_count // 2))


def run_thumbnail_tasks(
    rows: Iterable[Task], process: Callable[[Task], Result], workers: int,
) -> Iterator[Result]:
    if workers == 1:
        yield from map(process, rows)
        return
    remaining = iter(rows)
    with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="thumbnail") as executor:
        pending = {executor.submit(process, row) for row in islice(remaining, workers)}
        while pending:
            done, pending = wait(pending, return_when=FIRST_COMPLETED)
            for future in done:
                yield future.result()
            pending.update(executor.submit(process, row) for row in islice(remaining, len(done)))


@dataclass(slots=True)
class ScanSummary:
    seen: int = 0
    indexed: int = 0
    thumbnails: int = 0
    errors: int = 0
    deleted: int = 0
    skipped: int = 0
    error: str = ""


@dataclass(slots=True)
class FileSnapshot:
    path: Path
    size_bytes: int
    mtime: float
    mtime_ns: int


class Scanner:
    def __init__(self, db: Database, data_dir: Path):
        self.db = db
        self.cache_dir = data_dir / "cache"
        self._lock = asyncio.Lock()
        self._running_count = 0
        self._media_running_count = 0
        self._thumbnail_workers = thumbnail_worker_count()

    @property
    def is_running(self) -> bool:
        return self._running_count > 0

    @property
    def is_processing_media(self) -> bool:
        return self._media_running_count > 0

    async def scan(self, settings: Settings) -> ScanSummary:
        self._running_count += 1
        try:
            async with self._lock:
                return await asyncio.to_thread(self._scan_sync, settings)
        finally:
            self._running_count -= 1

    async def scan_path(self, settings: Settings, target: str | Path, action: str = "upsert") -> ScanSummary:
        self._running_count += 1
        try:
            async with self._lock:
                return await asyncio.to_thread(self._scan_path_sync, settings, Path(target), action)
        finally:
            self._running_count -= 1

    async def scan_file(self, settings: Settings, target: str | Path, action: str = "upsert") -> ScanSummary:
        self._running_count += 1
        try:
            async with self._lock:
                return await asyncio.to_thread(self._scan_file_sync, settings, Path(target), action)
        finally:
            self._running_count -= 1

    async def scan_folder(self, settings: Settings, target: str | Path, action: str = "upsert") -> ScanSummary:
        self._running_count += 1
        try:
            async with self._lock:
                return await asyncio.to_thread(self._scan_folder_sync, settings, Path(target), action)
        finally:
            self._running_count -= 1

    async def enqueue(self, target: str | Path, action: str = "upsert") -> None:
        clean_action = action if action in {"upsert", "delete"} else "upsert"
        clean_path = str(Path(target))
        with self.db.connect() as conn:
            conn.execute(
                """
                INSERT INTO scan_queue(path, action, status, updated_at)
                VALUES (?, ?, 'pending', CURRENT_TIMESTAMP)
                ON CONFLICT(path) DO UPDATE SET
                    action = excluded.action,
                    status = 'pending',
                    error = NULL,
                    updated_at = CURRENT_TIMESTAMP
                """,
                (clean_path, clean_action),
            )

    async def process_queue(self, settings: Settings, limit: int = 50) -> ScanSummary:
        self._running_count += 1
        try:
            async with self._lock:
                return await asyncio.to_thread(self._process_queue_sync, settings, limit)
        finally:
            self._running_count -= 1

    async def recheck_all_video_metadata(self, *, hdr_only: bool = False) -> ScanSummary:
        self._running_count += 1
        try:
            async with self._lock:
                return await asyncio.to_thread(self._recheck_all_video_metadata_sync, hdr_only=hdr_only)
        finally:
            self._running_count -= 1

    async def process_media_jobs(self, settings: Settings, limit: int | None = None) -> ScanSummary:
        self._media_running_count += 1
        try:
            async with self._lock:
                return await asyncio.to_thread(self._process_media_jobs_sync, settings, limit)
        finally:
            self._media_running_count -= 1

    def pending_media_jobs(self) -> int:
        with self.db.connect() as conn:
            return int(
                conn.execute(
                    "SELECT COUNT(*) AS count FROM media_jobs WHERE status IN ('pending', 'running')"
                ).fetchone()["count"]
            )

    def queue_thumbnail_upgrades(self) -> int:
        """Queue older cache entries once per generator version, independently of a library scan."""
        key = "thumbnail_cache_upgrade_version"
        with self.db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            previous = conn.execute("SELECT value FROM app_settings WHERE key = ?", (key,)).fetchone()
            if previous is not None and int(previous["value"]) >= THUMBNAIL_VERSION:
                return 0
            queued = conn.execute(
                """
                INSERT INTO media_jobs(video_id)
                SELECT id FROM videos WHERE missing = 0 AND thumb_version < ?
                ON CONFLICT(video_id) DO UPDATE SET
                    status = 'pending', attempts = 0, error = NULL, updated_at = CURRENT_TIMESTAMP
                WHERE media_jobs.status = 'error'
                   OR (media_jobs.status = 'pending' AND media_jobs.attempts >= 3)
                """,
                (THUMBNAIL_VERSION,),
            ).rowcount
            conn.execute(
                """INSERT INTO app_settings(key, value) VALUES (?, ?)
                   ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP""",
                (key, str(THUMBNAIL_VERSION)),
            )
            return queued

    def _scan_sync(self, settings: Settings) -> ScanSummary:
        summary = ScanSummary()
        root = Path(settings.video_root)
        if not root.is_dir():
            summary.error = "视频目录不存在或不是目录。"
            return summary

        extensions = {ext.lower() for ext in settings.video_extensions}
        existing = self._load_video_index()
        seen_paths: set[str] = set()
        changed: list[FileSnapshot] = []
        incomplete_ids: list[int] = []
        metadata_updates: list[tuple[int, str, str, int]] = []
        for snapshot in iter_video_files(root, extensions, settings, summary):
            path = snapshot.path
            path_text = str(path)
            summary.seen += 1
            seen_paths.add(path_text)
            row = existing.get(path_text)
            if row is None or not snapshot_matches(row, snapshot):
                changed.append(snapshot)
                continue

            relative_path = safe_relative_path(path, root)
            folder = relative_path.rpartition("/")[0] or "/"
            if row["relative_path"] != relative_path or row["folder"] != folder or not row["mtime_ns"]:
                metadata_updates.append((snapshot.mtime_ns, relative_path, folder, int(row["id"])))
            if media_data_incomplete(row) or (
                settings.scrolling_cover_enabled and row["media_job_status"] not in {"pending", "running", "error"}
                and self._needs_scrolling_thumbnail(row)
            ):
                incomplete_ids.append(int(row["id"]))

        summary.indexed = self._record_changed_files(changed, root, incomplete_ids, metadata_updates)
        if summary.errors:
            summary.error = "部分目录或文件无法读取，已保留现有索引。"
        else:
            missing = [row for path, row in existing.items() if path not in seen_paths]
            summary.deleted = self._delete_video_records(missing)
        return summary

    def _load_video_index(self) -> dict[str, object]:
        with self.db.connect() as conn:
            rows = conn.execute(
                """
                SELECT videos.*, media_jobs.status AS media_job_status
                FROM videos
                LEFT JOIN media_jobs ON media_jobs.video_id = videos.id
                """
            ).fetchall()
        return {str(row["path"]): row for row in rows}

    def _record_changed_files(
        self,
        snapshots: list[FileSnapshot],
        root: Path,
        incomplete_ids: list[int],
        metadata_updates: list[tuple[int, str, str, int]],
    ) -> int:
        if not snapshots and not incomplete_ids and not metadata_updates:
            return 0
        with self.db.connect() as conn:
            if metadata_updates:
                conn.executemany(
                    """
                    UPDATE videos
                    SET mtime_ns = ?, relative_path = ?, folder = ?
                    WHERE id = ?
                    """,
                    metadata_updates,
                )
            for snapshot in snapshots:
                path = snapshot.path
                relative_path = safe_relative_path(path, root)
                folder = relative_path.rpartition("/")[0] or "/"
                row = conn.execute(
                    """
                    INSERT INTO videos (
                        path, name, relative_path, folder, type, size_bytes,
                        mtime, mtime_ns, missing, thumb_status, thumb_error,
                        thumb_version, media_version, updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', NULL, ?, 0, CURRENT_TIMESTAMP)
                    ON CONFLICT(path) DO UPDATE SET
                        name = excluded.name,
                        relative_path = excluded.relative_path,
                        folder = excluded.folder,
                        type = excluded.type,
                        size_bytes = excluded.size_bytes,
                        duration_seconds = NULL,
                        width = NULL,
                        height = NULL,
                        aspect_ratio = NULL,
                        bit_depth = NULL,
                        is_10bit = NULL,
                        hdr_format = NULL,
                        hdr_checked = 0,
                        chroma_subsampling = NULL,
                        average_bitrate = NULL,
                        video_codec = NULL,
                        mtime = excluded.mtime,
                        mtime_ns = excluded.mtime_ns,
                        missing = 0,
                        thumb_status = 'pending',
                        thumb_error = NULL,
                        thumb_version = excluded.thumb_version,
                        media_version = 0,
                        updated_at = CURRENT_TIMESTAMP
                    RETURNING id
                    """,
                    (
                        str(path),
                        path.name,
                        relative_path,
                        folder,
                        detect_video_type(relative_path),
                        snapshot.size_bytes,
                        snapshot.mtime,
                        snapshot.mtime_ns,
                        THUMBNAIL_VERSION,
                    ),
                ).fetchone()
                self._remove_scrolling_thumbnail(int(row["id"]))
                self._enqueue_media_job(int(row["id"]), conn=conn)
            for video_id in incomplete_ids:
                self._enqueue_media_job(video_id, conn=conn)
        return len(snapshots)

    def retry_failed_thumbnails(self, video_id: int | None = None) -> list[int]:
        with self.db.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            rows = conn.execute(
                """SELECT videos.id FROM videos
                   LEFT JOIN media_jobs ON media_jobs.video_id = videos.id
                   WHERE videos.missing = 0
                     AND (videos.thumb_status = 'error' OR
                         (videos.thumb_version < ? AND media_jobs.status = 'error'))
                     AND (media_jobs.status IS NULL OR media_jobs.status NOT IN ('pending', 'running'))
                     AND (? IS NULL OR videos.id = ?)""", (THUMBNAIL_VERSION, video_id, video_id),
            ).fetchall()
            ids = [int(row["id"]) for row in rows]
            for item in ids:
                self._enqueue_media_job(item, conn=conn)
                conn.execute("UPDATE videos SET thumb_status = 'pending' WHERE id = ? AND thumb_status = 'error'", (item,))
        return ids

    def _enqueue_media_job(self, video_id: int, conn=None) -> None:
        def execute(connection) -> None:
            connection.execute(
                """
                INSERT INTO media_jobs(video_id, status, attempts, error, updated_at)
                VALUES (?, 'pending', 0, NULL, CURRENT_TIMESTAMP)
                ON CONFLICT(video_id) DO UPDATE SET
                    status = 'pending',
                    attempts = 0,
                    error = NULL,
                    updated_at = CURRENT_TIMESTAMP
                """,
                (video_id,),
            )

        if conn is not None:
            execute(conn)
            return
        with self.db.connect() as connection:
            execute(connection)

    def _scan_path_sync(
        self,
        settings: Settings,
        target: Path,
        action: str = "upsert",
        defer_media: bool = False,
    ) -> ScanSummary:
        root = Path(settings.video_root)
        target = Path(target)
        target = normalize_target(root, target)
        if target.exists() and target.is_dir():
            return self._scan_folder_sync(settings, target, action, defer_media)
        return self._scan_file_sync(settings, target, action, defer_media)

    def _scan_file_sync(
        self,
        settings: Settings,
        target: Path,
        action: str = "upsert",
        defer_media: bool = False,
    ) -> ScanSummary:
        summary = ScanSummary()
        root = Path(settings.video_root)
        target = Path(target)
        target = validate_target_in_root(root, target)
        LOGGER.info("Scanning single file only: %s; no full scan will run.", target)
        if action == "delete" or not target.exists():
            summary.deleted = self._delete_target_records(target)
            return summary

        extensions = {ext.lower() for ext in settings.video_extensions}
        if should_ignore_path(target, root, settings):
            summary.skipped = 1
            LOGGER.info("Skipped single-file scan for %s; ignored by settings.", target)
            return summary
        if not target.is_file() or target.suffix.lower() not in extensions:
            summary.skipped = 1
            LOGGER.info("Skipped single-file scan for %s; unsupported extension or not a file.", target)
            return summary

        summary.seen = 1
        summary.indexed = self._upsert_video(target, root, settings, defer_media=defer_media)
        LOGGER.info(
            "Single-file scan complete: seen=%s indexed=%s skipped=%s deleted=%s.",
            summary.seen,
            summary.indexed,
            summary.skipped,
            summary.deleted,
        )
        return summary

    def _scan_folder_sync(
        self,
        settings: Settings,
        target: Path,
        action: str = "upsert",
        defer_media: bool = False,
    ) -> ScanSummary:
        summary = ScanSummary()
        root = Path(settings.video_root)
        target = Path(target)
        target = validate_target_in_root(root, target)
        LOGGER.info("Scanning folder only: %s; siblings and root will not be scanned.", target)
        if action == "delete" or not target.exists():
            summary.deleted = self._delete_target_records(target)
            LOGGER.info("Folder scan deleted cached records: target=%s deleted=%s.", target, summary.deleted)
            return summary

        if not target.is_dir():
            summary.skipped = 1
            return summary

        extensions = {ext.lower() for ext in settings.video_extensions}
        seen_paths: set[str] = set()
        for snapshot in iter_video_files(target, extensions, settings, summary, ignore_root=root, count_unsupported=True):
            path = snapshot.path
            summary.seen += 1
            seen_paths.add(str(path))
            summary.indexed += self._upsert_video(path, root, settings, defer_media=defer_media)
        summary.deleted = self._delete_missing_under_target(target, seen_paths)
        LOGGER.info(
            "Folder scan complete: target=%s seen=%s indexed=%s skipped=%s missing=%s errors=%s.",
            target,
            summary.seen,
            summary.indexed,
            summary.skipped,
            summary.deleted,
            summary.errors,
        )
        return summary

    def _process_queue_sync(self, settings: Settings, limit: int) -> ScanSummary:
        total = ScanSummary()
        with self.db.connect() as conn:
            rows = conn.execute(
                """
                SELECT id, path, action
                FROM scan_queue
                WHERE status = 'pending'
                ORDER BY created_at ASC, id ASC
                LIMIT ?
                """,
                (limit,),
            ).fetchall()

        for row in rows:
            with self.db.connect() as conn:
                conn.execute(
                    "UPDATE scan_queue SET status = 'running', error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                    (row["id"],),
                )
            try:
                summary = self._scan_path_sync(settings, row["path"], row["action"], defer_media=True)
                total.seen += summary.seen
                total.indexed += summary.indexed
                total.thumbnails += summary.thumbnails
                total.errors += summary.errors
                total.deleted += summary.deleted
                total.skipped += summary.skipped
                with self.db.connect() as conn:
                    conn.execute("DELETE FROM scan_queue WHERE id = ?", (row["id"],))
            except Exception as exc:
                total.errors += 1
                with self.db.connect() as conn:
                    conn.execute(
                        """
                        UPDATE scan_queue
                        SET status = 'error', error = ?, updated_at = CURRENT_TIMESTAMP
                        WHERE id = ?
                        """,
                        (str(exc), row["id"]),
                    )
        return total

    def _process_media_jobs_sync(self, settings: Settings, limit: int | None = None) -> ScanSummary:
        summary = ScanSummary()
        workers = self._thumbnail_workers
        batch_size = workers * 2 if limit is None else limit
        with self.db.connect() as conn:
            rows = conn.execute(
                """
                SELECT media_jobs.id AS job_id, media_jobs.video_id, videos.path
                FROM media_jobs
                JOIN videos ON videos.id = media_jobs.video_id
                WHERE media_jobs.status = 'pending' AND media_jobs.attempts < 3
                ORDER BY media_jobs.created_at ASC, media_jobs.id ASC
                LIMIT ?
                """,
                (batch_size,),
            ).fetchall()

        for result in run_thumbnail_tasks(rows, lambda row: self._process_media_job(settings, row), workers):
            summary.seen += result.seen
            summary.indexed += result.indexed
            summary.thumbnails += result.thumbnails
            summary.errors += result.errors
        return summary

    def _process_media_job(self, settings: Settings, row) -> ScanSummary:
        job_id = int(row["job_id"])
        video_id = int(row["video_id"])
        path = Path(row["path"])
        with self.db.connect() as conn:
            claimed = conn.execute(
                """
                UPDATE media_jobs
                SET status = 'running', attempts = attempts + 1, error = NULL, updated_at = CURRENT_TIMESTAMP
                WHERE id = ? AND status = 'pending' AND attempts < 3
                """,
                (job_id,),
            ).rowcount
        if not claimed:
            return ScanSummary()

        previous_cover = None
        try:
            with self.db.connect() as conn:
                video = conn.execute("SELECT * FROM videos WHERE id = ?", (video_id,)).fetchone()
            if video is None:
                return ScanSummary(seen=1)
            if video["thumb_version"] < THUMBNAIL_VERSION and video["thumb_status"] == "ready" and video["thumb_path"]:
                if Path(video["thumb_path"]).is_file():
                    previous_cover = Path(video["thumb_path"])

            if not path.is_file():
                raise VideoToolError(f"Video file is unavailable: {path}")
            if previous_cover is None or int(video["media_version"] or 0) < MEDIA_VERSION or not video["hdr_checked"]:
                if not self._refresh_metadata(path, video_id):
                    raise VideoToolError(f"Unable to read video metadata: {path}")
                with self.db.connect() as conn:
                    video = conn.execute("SELECT * FROM videos WHERE id = ?", (video_id,)).fetchone()
                if video is None:
                    return ScanSummary(seen=1)
            thumbnail_is_current = (
                video["thumb_status"] == "ready"
                and int(video["thumb_version"] or 0) == THUMBNAIL_VERSION
                and bool(video["thumb_path"])
                and Path(video["thumb_path"]).is_file()
            )
            if not thumbnail_is_current:
                if not self._generate_and_record_thumbnail(
                    path, video_id, video["type"], video["duration_seconds"], settings.thumbnail_resolution,
                    preserve_existing=previous_cover is not None,
                ):
                    raise VideoToolError(f"Unable to generate thumbnail: {path}")
                if previous_cover is not None:
                    self._remove_replaced_cover(previous_cover, video_id)
            elif settings.scrolling_cover_enabled and self._needs_scrolling_thumbnail(video, video_id):
                self._generate_scrolling_thumbnail(path, video_id, video["duration_seconds"])
            elif video["type"] == "panorama":
                self._remove_scrolling_thumbnail(video_id)
            with self.db.connect() as conn:
                conn.execute("UPDATE videos SET media_version = ? WHERE id = ?", (MEDIA_VERSION, video_id))
                conn.execute("DELETE FROM media_jobs WHERE id = ?", (job_id,))
            return ScanSummary(seen=1, indexed=1, thumbnails=int(not thumbnail_is_current))
        except (VideoToolError, OSError) as exc:
            with self.db.connect() as conn:
                if previous_cover is None:
                    conn.execute(
                        """UPDATE videos SET thumb_error = CASE WHEN thumb_status = 'error'
                            THEN COALESCE(thumb_error, ?) ELSE ? END,
                            thumb_status = 'error', thumb_failed_at = CURRENT_TIMESTAMP
                            WHERE id = ?""", (str(exc), str(exc), video_id),
                    )
                conn.execute(
                    """
                    UPDATE media_jobs
                    SET status = CASE WHEN attempts >= 3 THEN 'error' ELSE 'pending' END,
                        error = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                    """,
                    (str(exc), job_id),
                )
            return ScanSummary(seen=1, errors=1)

    def _upsert_video(self, path: Path, root: Path, settings: Settings, defer_media: bool = False) -> int:
        stat = path.stat()
        path_text = str(path)
        name = path.name
        relative_path = safe_relative_path(path, root)
        folder = relative_path.rpartition("/")[0] or "/"

        unchanged_thumbnail_args: tuple[int, str, float | None] | None = None
        unchanged_scrolling_args: tuple[int, float | None] | None = None
        unchanged_metadata_id: int | None = None
        with self.db.connect() as conn:
            row = conn.execute("SELECT * FROM videos WHERE path = ?", (path_text,)).fetchone()
            unchanged = row and row["mtime"] == stat.st_mtime and row["size_bytes"] == stat.st_size
            if unchanged:
                row_id = int(row["id"])
                conn.execute(
                    """
                    UPDATE videos
                    SET missing = 0, relative_path = ?, folder = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                    """,
                    (relative_path, folder, row_id),
                )
                thumb_path = row["thumb_path"]
                thumb_missing = not thumb_path or not Path(thumb_path).exists()
                if (
                    int(row["media_version"] or 0) < MEDIA_VERSION
                    and not metadata_values_complete(row)
                ) or int(row["hdr_checked"] or 0) != 1:
                    unchanged_metadata_id = row_id
                version_stale = row["thumb_version"] != THUMBNAIL_VERSION
                if row["thumb_status"] in {"pending", "error"} or thumb_missing or version_stale:
                    unchanged_thumbnail_args = (row_id, row["type"], row["duration_seconds"])
                elif settings.scrolling_cover_enabled and self._needs_scrolling_thumbnail(row):
                    unchanged_scrolling_args = (row_id, row["duration_seconds"])
        if row and unchanged:
            if defer_media:
                if unchanged_metadata_id is not None or unchanged_thumbnail_args is not None or unchanged_scrolling_args is not None:
                    self._enqueue_media_job(row_id)
                return 0
            if unchanged_metadata_id is not None:
                self._refresh_metadata(path, unchanged_metadata_id)
            if unchanged_thumbnail_args is not None:
                row_id, cached_type, cached_duration = unchanged_thumbnail_args
                self._generate_and_record_thumbnail(
                    path,
                    row_id,
                    cached_type,
                    cached_duration,
                    settings.thumbnail_resolution,
                )
            elif unchanged_scrolling_args is not None:
                row_id, cached_duration = unchanged_scrolling_args
                self._generate_scrolling_thumbnail(path, row_id, cached_duration)
            return 0

        if defer_media:
            snapshot = FileSnapshot(path, stat.st_size, stat.st_mtime, stat.st_mtime_ns)
            return self._record_changed_files([snapshot], root, [], [])

        duration = None
        width = None
        height = None
        bit_depth = None
        video_codec = None
        chroma_subsampling = None
        average_bitrate = None
        is_10bit = None
        hdr_format = None
        hdr_checked = 0
        thumb_status = "pending"
        thumb_error = None
        try:
            probe = probe_video(path)
            duration = probe.duration_seconds
            width = probe.width
            height = probe.height
            bit_depth = probe.bit_depth
            is_10bit = is_tenbit_depth(bit_depth)
            video_codec = probe.codec_name
            chroma_subsampling = probe.chroma_subsampling
            average_bitrate = probe.average_bitrate
            hdr_format = probe.hdr_format
            hdr_checked = 1
        except (VideoToolError, OSError) as exc:
            thumb_status = "error"
            thumb_error = str(exc)
        aspect_ratio = calculate_aspect_ratio(width, height)
        video_type = detect_video_type(relative_path, width, height)

        thumb_path = str(self.cache_dir / f"{stable_id(path_text)}.webp")
        with self.db.connect() as conn:
            conn.execute(
                """
                INSERT INTO videos (
                    path, name, relative_path, folder, type, size_bytes, duration_seconds,
                    width, height, aspect_ratio, bit_depth, is_10bit, chroma_subsampling,
                    average_bitrate, video_codec, mtime,
                    missing, thumb_status, thumb_error, thumb_failed_at, thumb_path, thumb_version, media_version, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, CASE WHEN ? = 'error' THEN CURRENT_TIMESTAMP ELSE NULL END, ?, ?, 0, CURRENT_TIMESTAMP)
                ON CONFLICT(path) DO UPDATE SET
                    name = excluded.name,
                    relative_path = excluded.relative_path,
                    folder = excluded.folder,
                    type = excluded.type,
                    size_bytes = excluded.size_bytes,
                    duration_seconds = excluded.duration_seconds,
                    width = excluded.width,
                    height = excluded.height,
                    aspect_ratio = excluded.aspect_ratio,
                    bit_depth = excluded.bit_depth,
                    is_10bit = excluded.is_10bit,
                    chroma_subsampling = excluded.chroma_subsampling,
                    average_bitrate = excluded.average_bitrate,
                    video_codec = excluded.video_codec,
                    mtime = excluded.mtime,
                    missing = 0,
                    thumb_status = excluded.thumb_status,
                    thumb_error = excluded.thumb_error,
                    thumb_failed_at = excluded.thumb_failed_at,
                    thumb_path = excluded.thumb_path,
                    thumb_version = excluded.thumb_version,
                    media_version = 0,
                    updated_at = CURRENT_TIMESTAMP
                """,
                (
                    path_text,
                    name,
                    relative_path,
                    folder,
                    video_type,
                    stat.st_size,
                    duration,
                    width,
                    height,
                    aspect_ratio,
                    bit_depth,
                    is_10bit,
                    chroma_subsampling,
                    average_bitrate,
                    video_codec,
                    stat.st_mtime,
                    thumb_status,
                    thumb_error,
                    thumb_status,
                    thumb_path,
                    THUMBNAIL_VERSION,
                ),
            )
            conn.execute(
                "UPDATE videos SET hdr_format = ?, hdr_checked = ? WHERE path = ?",
                (hdr_format, hdr_checked, path_text),
            )
            row = conn.execute("SELECT id FROM videos WHERE path = ?", (path_text,)).fetchone()
            video_id = int(row["id"])

        self._remove_scrolling_thumbnail(video_id)
        if thumb_status == "pending" and self._generate_and_record_thumbnail(
            path,
            video_id,
            video_type,
            duration,
            settings.thumbnail_resolution,
        ):
            with self.db.connect() as conn:
                conn.execute(
                    "UPDATE videos SET media_version = ? WHERE id = ?",
                    (MEDIA_VERSION, video_id),
                )
        return 1

    async def update_video_type(self, video_id: int, video_type: str, settings: Settings) -> bool:
        async with self._lock:
            return await asyncio.to_thread(self._update_video_type_sync, video_id, video_type, settings)

    def _update_video_type_sync(self, video_id: int, video_type: str, settings: Settings) -> bool:
        with self.db.connect() as conn:
            row = conn.execute("SELECT path, duration_seconds FROM videos WHERE id = ?", (video_id,)).fetchone()
            if row is None:
                return False
            conn.execute(
                """UPDATE videos
                   SET type = ?, thumb_status = 'pending', thumb_version = 0, updated_at = CURRENT_TIMESTAMP
                   WHERE id = ?""", (video_type, video_id),
            )
        self._generate_and_record_thumbnail(
            Path(row["path"]),
            video_id,
            video_type,
            row["duration_seconds"],
            settings.thumbnail_resolution,
        )
        return True

    async def refresh_all_thumbnails(self, settings: Settings) -> int:
        async with self._lock:
            return await asyncio.to_thread(self.rebuild_all_thumbnails, settings)

    def rebuild_all_thumbnails(self, settings: Settings) -> int:
        with self.db.connect() as conn:
            rows = conn.execute(
                """
                SELECT id, path, type, duration_seconds, thumb_path
                FROM videos
                WHERE missing = 0
                ORDER BY id ASC
                """
            ).fetchall()
            conn.execute(
                """
                UPDATE videos
                SET thumb_status = 'pending',
                    thumb_error = NULL,
                    thumb_version = 0,
                    updated_at = CURRENT_TIMESTAMP
                WHERE missing = 0
                """
            )

        def rebuild(row) -> None:
            self._delete_thumbnail_files(row)
            self._generate_and_record_thumbnail(
                Path(row["path"]),
                int(row["id"]),
                row["type"],
                row["duration_seconds"],
                settings.thumbnail_resolution,
            )

        for _ in run_thumbnail_tasks(rows, rebuild, self._thumbnail_workers):
            pass
        return len(rows)

    async def refresh_panorama_types(self) -> int:
        async with self._lock:
            return await asyncio.to_thread(self.recheck_panorama_types)

    def recheck_panorama_types(self) -> int:
        with self.db.connect() as conn:
            rows = conn.execute(
                """
                SELECT id, path, relative_path, type, duration_seconds, width, height
                FROM videos
                WHERE missing = 0
                ORDER BY id ASC
                """
            ).fetchall()

        changed = 0
        for row in rows:
            if row["type"] == "panorama":
                continue
            if detect_video_type(row["relative_path"] or Path(row["path"]).name, row["width"], row["height"]) != "panorama":
                continue
            video_id = int(row["id"])
            path = Path(row["path"])
            with self.db.connect() as conn:
                conn.execute(
                    """
                    UPDATE videos
                    SET type = 'panorama', thumb_status = 'pending', thumb_version = 0, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                    """,
                    (video_id,),
                )
            self._generate_and_record_thumbnail(path, video_id, "panorama", row["duration_seconds"])
            changed += 1
        return changed

    async def rebuild_portrait_thumbnails(self, settings: Settings, progress=None) -> ScanSummary:
        self._running_count += 1
        try:
            async with self._lock:
                return await asyncio.to_thread(self._rebuild_portrait_thumbnails_sync, settings, progress)
        finally:
            self._running_count -= 1

    def _rebuild_portrait_thumbnails_sync(self, settings: Settings, progress=None) -> ScanSummary:
        with self.db.connect() as conn:
            rows = conn.execute("SELECT id,path,duration_seconds FROM videos WHERE missing=0 AND type='flat' ORDER BY id").fetchall()

        def rebuild(row) -> ScanSummary:
            try:
                path = Path(row['path'])
                width, height = probe_video_geometry(path)
                if height <= width:
                    return ScanSummary(seen=1, skipped=1)
                if not self._generate_and_record_thumbnail(
                    path, row['id'], 'flat', row['duration_seconds'], settings.thumbnail_resolution,
                    preserve_existing=True,
                ):
                    return ScanSummary(seen=1, errors=1)
                with self.db.connect() as conn:
                    conn.execute('UPDATE videos SET width=?,height=?,aspect_ratio=? WHERE id=?',
                                 (width, height, width / height, row['id']))
                return ScanSummary(seen=1, indexed=1)
            except (VideoToolError, OSError):
                return ScanSummary(seen=1, errors=1)

        summary = ScanSummary()
        for result in run_thumbnail_tasks(rows, rebuild, self._thumbnail_workers):
            summary.seen += result.seen
            summary.indexed += result.indexed
            summary.skipped += result.skipped
            summary.errors += result.errors
            if progress:
                progress(summary, len(rows))
        return summary

    async def rebuild_scrolling_thumbnails(self, settings: Settings, progress=None) -> ScanSummary:
        self._running_count += 1
        try:
            async with self._lock:
                return await asyncio.to_thread(self._rebuild_scrolling_thumbnails_sync, settings, progress)
        finally:
            self._running_count -= 1

    def _rebuild_scrolling_thumbnails_sync(self, settings: Settings, progress=None) -> ScanSummary:
        with self.db.connect() as conn:
            rows = conn.execute(
                """SELECT id, path, duration_seconds FROM videos
                   WHERE missing = 0 AND type = 'flat' AND thumb_status = 'ready' ORDER BY id"""
            ).fetchall()

        def rebuild(row) -> bool:
            return self._generate_scrolling_thumbnail(Path(row["path"]), int(row["id"]), row["duration_seconds"])

        summary = ScanSummary()
        for generated in run_thumbnail_tasks(rows, rebuild, self._thumbnail_workers):
            summary.seen += 1
            if generated:
                summary.indexed += 1
                summary.thumbnails += 1
            else:
                summary.errors += 1
            if progress:
                progress(summary, len(rows))
        return summary

    def _recheck_all_video_metadata_sync(self, *, hdr_only: bool = False) -> ScanSummary:
        summary = ScanSummary()
        with self.db.connect() as conn:
            rows = conn.execute(
                """
                SELECT id, path
                FROM videos
                WHERE missing = 0
                ORDER BY id ASC
                """
            ).fetchall()

        for row in rows:
            summary.seen += 1
            path = Path(row["path"])
            if not path.exists() or not path.is_file():
                summary.errors += 1
                continue
            if self._refresh_metadata(path, int(row["id"]), hdr_only=hdr_only):
                summary.indexed += 1
            else:
                summary.errors += 1
        return summary

    def _refresh_metadata(self, path: Path, video_id: int, *, hdr_only: bool = False) -> bool:
        try:
            probe = probe_video(path)
        except (VideoToolError, OSError):
            return False
        if hdr_only:
            if not probe.hdr_probe_complete:
                return False
            with self.db.connect() as conn:
                conn.execute(
                    "UPDATE videos SET hdr_format = ?, hdr_checked = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                    (probe.hdr_format, video_id),
                )
            return True
        with self.db.connect() as conn:
            row = conn.execute("SELECT relative_path FROM videos WHERE id = ?", (video_id,)).fetchone()
            if row is None:
                return False
            video_type = detect_video_type(row["relative_path"] or path.name, probe.width, probe.height)
            conn.execute(
                """
                UPDATE videos
                SET duration_seconds = ?,
                    width = ?,
                    height = ?,
                    aspect_ratio = ?,
                    bit_depth = ?,
                    is_10bit = ?,
                    chroma_subsampling = ?,
                    average_bitrate = ?,
                    video_codec = ?,
                    hdr_format = ?,
                    hdr_checked = 1,
                    type = CASE WHEN ? = 'panorama' THEN 'panorama' ELSE type END,
                    media_version = CASE
                        WHEN thumb_status = 'ready' AND thumb_version = ? THEN ?
                        ELSE media_version
                    END,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                (
                    probe.duration_seconds,
                    probe.width,
                    probe.height,
                    calculate_aspect_ratio(probe.width, probe.height),
                    probe.bit_depth,
                    is_tenbit_depth(probe.bit_depth),
                    probe.chroma_subsampling,
                    probe.average_bitrate,
                    probe.codec_name,
                    probe.hdr_format,
                    video_type,
                    THUMBNAIL_VERSION,
                    MEDIA_VERSION,
                    video_id,
                ),
            )
        return True

    def _generate_and_record_thumbnail(
        self,
        path: Path,
        video_id: int,
        video_type: str,
        duration: float | None,
        thumbnail_resolution: int = 576,
        *,
        preserve_existing: bool = False,
    ) -> bool:
        try:
            final_thumb_path = self.cache_dir / f"{video_id}.webp"
            self.cache_dir.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix="thumbnail-", dir=self.cache_dir) as temporary:
                staged = Path(temporary) / "thumb.webp"
                staged_preview = Path(temporary) / "preview.webp"
                staged_scrolling = Path(temporary) / "scrolling.webp"
                generate_thumbnail(path, staged, video_type, duration, thumbnail_resolution,
                                   staged_scrolling if video_type == "flat" else None)
                if staged.is_file():
                    generate_preview_thumbnail(staged, staged_preview)
                    staged.replace(final_thumb_path)
                if staged_preview.is_file():
                    staged_preview.replace(self.cache_dir / f"{video_id}-preview.webp")
                if staged_scrolling.is_file():
                    staged_scrolling.replace(self.cache_dir / f"{video_id}-scrolling.webp")
                else:
                    self._remove_scrolling_thumbnail(video_id)
            with self.db.connect() as conn:
                conn.execute(
                    """
                    UPDATE videos
                    SET thumb_status = 'ready', thumb_error = NULL, thumb_failed_at = NULL, thumb_path = ?, thumb_version = ?, thumb_revision = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                    """,
                    (str(final_thumb_path), THUMBNAIL_VERSION, time.time_ns(), video_id),
                )
            return True
        except (VideoToolError, OSError) as exc:
            if preserve_existing:
                LOGGER.warning("Thumbnail rebuild failed for video %s; keeping previous cover: %s", video_id, exc)
                return False
            with self.db.connect() as conn:
                conn.execute(
                    """
                    UPDATE videos
                    SET thumb_status = 'error', thumb_error = ?, thumb_failed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                    """,
                    (str(exc), video_id),
                )
            return False

    def _needs_scrolling_thumbnail(self, row, video_id: int | None = None) -> bool:
        return (
            row["type"] == "flat" and row["thumb_status"] == "ready"
            and not (self.cache_dir / f"{video_id if video_id is not None else row['id']}-scrolling.webp").is_file()
        )

    def _remove_replaced_cover(self, previous: Path, video_id: int) -> None:
        try:
            previous = previous.resolve()
            current = (self.cache_dir / f"{video_id}.webp").resolve()
            if previous != current and previous.is_relative_to(self.cache_dir.resolve()) and previous.suffix.lower() == ".webp":
                previous.unlink(missing_ok=True)
        except OSError as exc:
            LOGGER.warning("Failed to remove replaced thumbnail for video %s: %s", video_id, exc)

    def _remove_scrolling_thumbnail(self, video_id: int) -> None:
        try:
            (self.cache_dir / f"{video_id}-scrolling.webp").unlink(missing_ok=True)
        except OSError as exc:
            LOGGER.warning("Failed to remove rolling cover for video %s: %s", video_id, exc)

    def _generate_scrolling_thumbnail(self, path: Path, video_id: int, duration: float | None) -> bool:
        # A sequence belongs to the current main cover. Revoke the previous one
        # before regeneration so failures always fall back to that main cover.
        self._remove_scrolling_thumbnail(video_id)
        output = self.cache_dir / f"{video_id}-scrolling.webp"
        try:
            generate_scrolling_thumbnail(path, output, duration)
            return output.is_file()
        except (VideoToolError, OSError) as exc:
            self._remove_scrolling_thumbnail(video_id)
            LOGGER.warning("Rolling cover generation failed for video %s; keeping main cover: %s", video_id, exc)
            return False

    def _delete_target_records(self, target: Path) -> int:
        target_text = str(target)
        prefix = f"{target_text.rstrip('/')}/"
        with self.db.connect() as conn:
            rows = conn.execute(
                """
                SELECT id, path, thumb_path
                FROM videos
                WHERE path = ? OR path LIKE ?
                """,
                (target_text, f"{prefix}%"),
            ).fetchall()
        return self._delete_video_records(rows)

    def _delete_missing_under_target(self, target: Path, seen_paths: set[str]) -> int:
        target_text = str(target)
        prefix = f"{target_text.rstrip('/')}/"
        with self.db.connect() as conn:
            rows = conn.execute(
                """
                SELECT id, path, thumb_path
                FROM videos
                WHERE path = ? OR path LIKE ?
                """,
                (target_text, f"{prefix}%"),
            ).fetchall()
        rows_to_delete = [row for row in rows if row["path"] not in seen_paths]
        return self._delete_video_records(rows_to_delete)

    def _delete_missing(self, seen_paths: set[str]) -> int:
        with self.db.connect() as conn:
            rows = conn.execute("SELECT id, path, thumb_path FROM videos").fetchall()
        rows_to_delete = [row for row in rows if row["path"] not in seen_paths]
        return self._delete_video_records(rows_to_delete)

    def _delete_video_records(self, rows) -> int:
        if not rows:
            return 0
        for row in rows:
            self._delete_thumbnail_files(row)
        with self.db.connect() as conn:
            conn.executemany("DELETE FROM videos WHERE id = ?", [(row["id"],) for row in rows])
        return len(rows)

    def _delete_thumbnail_files(self, row) -> None:
        cache_root = self.cache_dir.resolve(strict=False)
        candidates = [
            Path(row["thumb_path"]) if row["thumb_path"] else None,
            self.cache_dir / f"{row['id']}.webp",
            self.cache_dir / f"{row['id']}-preview.webp",
            self.cache_dir / f"{row['id']}-scrolling.webp",
            self.cache_dir / f"{stable_id(row['path'])}.webp",
        ]
        stream_dir = self.cache_dir / "streams"
        if stream_dir.exists():
            candidates.extend(stream_dir.glob(f"stream-{int(row['id'])}-*.mp4"))
            candidates.extend(stream_dir.glob(f"hls-{int(row['id'])}-*"))
        for candidate in candidates:
            if candidate is None:
                continue
            resolved = candidate.resolve(strict=False)
            try:
                resolved.relative_to(cache_root)
            except ValueError:
                LOGGER.warning("Skipped cache cleanup outside cache dir: %s", resolved)
                continue
            try:
                if resolved.is_dir():
                    for child in resolved.glob("*"):
                        if child.is_file():
                            child.unlink(missing_ok=True)
                    resolved.rmdir()
                else:
                    resolved.unlink(missing_ok=True)
            except OSError as exc:
                LOGGER.warning("Failed to delete cached thumbnail %s: %s", resolved, exc)


def stable_id(value: str) -> str:
    import hashlib

    return hashlib.sha1(value.encode("utf-8")).hexdigest()


def iter_video_files(
    scan_root: Path,
    extensions: set[str],
    settings: Settings,
    summary: ScanSummary,
    *,
    ignore_root: Path | None = None,
    count_unsupported: bool = False,
):
    ignore_root = ignore_root or scan_root
    pending = [scan_root]
    while pending:
        directory = pending.pop()
        try:
            with os.scandir(directory) as entries:
                for entry in entries:
                    path = Path(entry.path)
                    if should_ignore_path(path, ignore_root, settings):
                        summary.skipped += 1
                        continue
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            pending.append(path)
                            continue
                        if not entry.is_file(follow_symlinks=False) or path.suffix.lower() not in extensions:
                            if count_unsupported:
                                summary.skipped += 1
                            continue
                        stat = entry.stat(follow_symlinks=False)
                    except OSError:
                        summary.errors += 1
                        continue
                    yield FileSnapshot(path, stat.st_size, stat.st_mtime, stat.st_mtime_ns)
        except OSError:
            summary.errors += 1


def snapshot_matches(row, snapshot: FileSnapshot) -> bool:
    if int(row["size_bytes"] or 0) != snapshot.size_bytes:
        return False
    recorded_ns = int(row["mtime_ns"] or 0)
    if recorded_ns:
        return recorded_ns == snapshot.mtime_ns
    return float(row["mtime"] or 0) == snapshot.mtime


def media_data_incomplete(row) -> bool:
    if row["media_job_status"] in {"pending", "running", "error"}:
        return False
    thumb_path = row["thumb_path"]
    thumbnail_missing = (
        row["thumb_status"] != "ready"
        or row["thumb_version"] != THUMBNAIL_VERSION
        or not thumb_path
        or not Path(thumb_path).exists()
    )
    if int(row["media_version"] or 0) >= MEDIA_VERSION:
        return thumbnail_missing or int(row["hdr_checked"] or 0) != 1
    return thumbnail_missing or not metadata_values_complete(row) or int(row["hdr_checked"] or 0) != 1


def metadata_values_complete(row) -> bool:
    return all(
        row[column] is not None
        for column in (
            "duration_seconds",
            "width",
            "height",
            "bit_depth",
            "chroma_subsampling",
            "average_bitrate",
        )
    )


def calculate_aspect_ratio(width: int | None, height: int | None) -> float | None:
    if not width or not height:
        return None
    return round(width / height, 4)


def is_tenbit_depth(bit_depth: int | None) -> int | None:
    if bit_depth is None:
        return None
    return 1 if bit_depth >= 10 else 0


def safe_relative_path(path: Path, root: Path) -> str:
    try:
        return path.relative_to(root).as_posix()
    except ValueError:
        return path.name


def should_ignore_path(path: Path, root: Path, settings: Settings) -> bool:
    try:
        relative = path.relative_to(root)
    except ValueError:
        try:
            relative = path.relative_to(root.resolve())
        except ValueError:
            relative = Path(path.name)

    parts = relative.parts or (path.name,)
    if settings.ignore_dotfiles and any(part.startswith(".") for part in parts):
        return True

    relative_text = relative.as_posix()
    for pattern in settings.ignore_name_patterns:
        if any(fnmatch.fnmatchcase(part, pattern) for part in parts):
            return True
        if fnmatch.fnmatchcase(relative_text, pattern):
            return True
    return False


def normalize_target(root: Path, target: Path) -> Path:
    if target.is_absolute():
        return target
    return root / target


def validate_target_in_root(root: Path, target: Path) -> Path:
    root_resolved = root.resolve()
    target = normalize_target(root_resolved, target)
    target_resolved = target.resolve() if target.exists() else target.resolve(strict=False)
    try:
        target_resolved.relative_to(root_resolved)
    except ValueError as exc:
        raise VideoToolError(f"Scan target is outside video root: {target_resolved}") from exc
    return target_resolved
