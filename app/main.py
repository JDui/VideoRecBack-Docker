from __future__ import annotations

import asyncio
import logging
import os
import random
import re
import stat
import time
import zlib
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlencode, urlsplit

from fastapi import FastAPI, Form, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from jinja2 import Template
from starlette.datastructures import Headers, QueryParams
from starlette.middleware.gzip import GZipMiddleware

from app.config import (
    Settings,
    clamp_days,
    clamp_percent,
    load_settings,
    normalize_extensions,
    normalize_ignore_patterns,
    normalize_hls_cache_max_mb,
    normalize_hls_encoder,
    normalize_intranet_host,
    normalize_intranet_port,
    normalize_intranet_redirect_protocol,
    normalize_quality,
    normalize_seek_seconds,
    normalize_scrolling_cover_cycle,
    normalize_thumbnail_resolution,
    save_settings,
)
from app.db import Database
from app.dates import archive_datetime, archive_timezone, date_boundary
from app.thumbnail_errors import describe_thumbnail_error
from app.formatting import format_bitrate, format_date, format_duration, format_size
from app.home import home_content, memory_date_values, random_playback_video, random_videos
from app.media import (
    build_range_response,
    get_transcode_color,
    record_hls_heartbeat,
    resolve_hls_playlist,
    resolve_hls_segment,
    resolve_stream_path,
    stop_hls_transcode,
)
from app.scanner import THUMBNAIL_LAYOUT_VERSION, Scanner, calculate_aspect_ratio, is_tenbit_depth
from app.thumbnails import VideoToolError, flat_thumbnail_layout, generate_preview_thumbnail, probe_video


BASE_DIR = Path(__file__).resolve().parent
LOGGER = logging.getLogger(__name__)
TIMELINE_MIN_YEAR = 2010
TIMELINE_PAGE_SIZE = 180
INTRANET_HEALTH_GIF = bytes.fromhex("47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b")
INTRANET_HEALTH_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Private-Network": "true",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
}
INTRANET_PROBE_NONCE_PATTERN = re.compile(r"[A-Za-z0-9_-]{16,128}")


def normalize_opener_origin(value: str) -> str | None:
    try:
        parsed = urlsplit(value)
        _ = parsed.port
    except ValueError:
        return None
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path
        or parsed.query
        or parsed.fragment
    ):
        return None
    return f"{parsed.scheme}://{parsed.netloc}"


def accepts_gzip(headers: Headers) -> bool:
    return any(token.strip().lower() == "gzip" for token in headers.get("accept-encoding", "").split(","))


class BrowserCompression(GZipMiddleware):
    """Compress browser resources only. Media streams and byte ranges must pass through unchanged."""

    async def __call__(self, scope, receive, send):
        path = scope.get("path", "")
        if scope["type"] == "http" and (
            path.startswith("/static/") or path in {"/timeline-batch", "/home/random", "/random"}
            or path.endswith("/play")
        ):
            headers = Headers(scope=scope)
            if "range" not in headers and accepts_gzip(headers):
                return await super().__call__(scope, receive, send)
        await self.app(scope, receive, send)


class BrowserAssets(StaticFiles):
    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        if response.status_code in (200, 304) and "v" in QueryParams(scope["query_string"]):
            response.headers["Cache-Control"] = "private, max-age=86400"
        return response


def create_app() -> FastAPI:
    config_dir = Path(os.getenv("APP_CONFIG_DIR", "/config"))
    data_dir = Path(os.getenv("APP_DATA_DIR", "/data"))
    db = Database(data_dir)
    db.init()
    scanner = Scanner(db, data_dir)

    app = FastAPI(title="VideoRecBack")
    app.state.config_dir = config_dir
    app.state.data_dir = data_dir
    app.state.db = db
    app.state.scanner = scanner
    app.state.maintenance_task = None
    app.state.media_task = None
    app.state.preview_thumbnail_lock = asyncio.Lock()
    app.state.manual_scan_pending = False
    app.state.manual_scan_error = ""
    app.state.manual_scan_partial = False
    app.state.thumbnail_refresh_pending = False
    app.state.metadata_recheck_pending = False
    app.state.hdr_recheck_status = {"status": "idle"}
    app.state.portrait_refresh_status = {"status": "idle"}
    app.state.scrolling_refresh_status = {"status": "idle"}
    app.add_middleware(BrowserCompression, minimum_size=1024, compresslevel=3)
    app.mount("/static", BrowserAssets(directory=BASE_DIR / "static"), name="static")
    templates = Jinja2Templates(directory=BASE_DIR / "templates")
    templates.env.globals['flat_thumbnail_layout'] = flat_thumbnail_layout
    templates.env.globals['thumbnail_layout_version'] = THUMBNAIL_LAYOUT_VERSION
    templates.env.filters["duration"] = format_duration
    templates.env.filters["size"] = format_size
    templates.env.filters["date"] = format_date
    templates.env.filters["bitrate"] = format_bitrate
    templates.env.filters["hdr_standard"] = lambda value: {"Dolby Vision": "杜比视界"}.get(value, value)
    templates.env.filters["memory_year"] = lambda value: archive_datetime(value).year

    def is_home_request(request: Request) -> bool:
        library_params = {
            "view", "type", "duration", "aspect", "folder", "q",
            "calendar_zoom", "calendar_year", "calendar_month", "date_from", "date_to",
        }
        return request.url.path == "/" and not library_params.intersection(request.query_params)

    def intranet_preflight(request: Request, settings: Settings):
        if (
            not is_home_request(request)
            or request.cookies.get("vbr_intranet_checked") == "1"
            or not settings.intranet_auto_redirect_enabled
            or not settings.intranet_keepalive_enabled
            or not settings.intranet_redirect_host
            or request.query_params.get("_vbr_skip_intranet") == "1"
        ):
            return None
        protocol = settings.intranet_redirect_protocol
        default_port = 443 if protocol == "https" else 80
        if (
            request.url.scheme == protocol
            and request.url.hostname == settings.intranet_redirect_host.lower()
            and (request.url.port or default_port) == int(settings.intranet_redirect_port or default_port)
        ):
            return None
        fallback_url = request.url.include_query_params(_vbr_skip_intranet="1")
        return templates.TemplateResponse(
            request,
            "intranet_preflight.html",
            {"settings": settings, "fallback_url": f"{fallback_url.path}?{fallback_url.query}"},
            headers={"Cache-Control": "no-store"},
        )

    @app.on_event("startup")
    async def startup() -> None:
        sync_settings_to_db(db, load_settings(config_dir))
        queued = await asyncio.to_thread(scanner.queue_thumbnail_upgrades)
        if queued:
            LOGGER.info("Queued %s covers for the thumbnail cache upgrade.", queued)
        app.state.maintenance_task = asyncio.create_task(background_maintenance(app))
        app.state.media_task = asyncio.create_task(background_media_worker(app))

    @app.on_event("shutdown")
    async def shutdown() -> None:
        for task in (app.state.maintenance_task, app.state.media_task):
            if task:
                task.cancel()

    @app.get("/home/random")
    def home_random(request: Request):
        raw_ids = request.query_params.get("selected", request.query_params.get("exclude", ""))
        try:
            ids = [int(value) for value in raw_ids.split(",") if value]
        except ValueError:
            raise HTTPException(status_code=400, detail="Invalid video IDs")
        if len(ids) > 3 or any(value < 1 for value in ids):
            raise HTTPException(status_code=400, detail="Invalid video IDs")
        videos = random_videos(db, selected=ids) if "selected" in request.query_params else random_videos(db, ids)
        html = templates.get_template("_home_random.html").render(
            videos=videos, settings=load_settings(config_dir)
        )
        return JSONResponse({"html": html}, headers={"Cache-Control": "no-store"})

    @app.get("/home/thumbnail-errors")
    async def thumbnail_errors(offset: int = 0):
        if offset < 0:
            raise HTTPException(status_code=400, detail="Invalid offset")
        with db.connect() as conn:
            total = conn.execute(
                "SELECT COUNT(*) FROM videos WHERE missing = 0 AND thumb_status = 'error'"
            ).fetchone()[0]
            rows = conn.execute(
                """
                SELECT videos.id, videos.name, videos.path, videos.thumb_error, videos.thumb_failed_at,
                    videos.thumb_status, media_jobs.status AS job_status
                FROM videos LEFT JOIN media_jobs ON media_jobs.video_id = videos.id
                WHERE videos.missing = 0 AND videos.thumb_status = 'error'
                ORDER BY videos.mtime DESC, videos.id DESC LIMIT 50 OFFSET ?
                """,
                (offset,),
            ).fetchall()
        return JSONResponse({
            "total": total,
            "videos": [thumbnail_error_payload(row) for row in rows],
            "next_offset": offset + len(rows) if offset + len(rows) < total else None,
        }, headers={"Cache-Control": "no-store"})

    @app.post("/home/thumbnail-errors/retry")
    async def retry_thumbnail_errors(video_id: int | None = Form(None)):
        if video_id is not None:
            get_video(db, video_id)
        queued = await asyncio.to_thread(scanner.retry_failed_thumbnails, video_id)
        return {"ok": True, "queued": len(queued), "video_ids": queued}

    @app.get("/home/thumbnail-status")
    async def thumbnail_status(ids: str):
        try:
            video_ids = list(dict.fromkeys(int(value) for value in ids.split(",")))
        except ValueError:
            raise HTTPException(status_code=400, detail="Invalid video IDs")
        if not video_ids or len(video_ids) > 100 or any(value < 1 for value in video_ids):
            raise HTTPException(status_code=400, detail="Invalid video IDs")
        placeholders = ",".join("?" for _ in video_ids)
        with db.connect() as conn:
            rows = conn.execute(
                f"""SELECT videos.id, videos.thumb_status, videos.thumb_error, videos.thumb_failed_at,
                    media_jobs.status AS job_status
                    FROM videos LEFT JOIN media_jobs ON media_jobs.video_id = videos.id
                    WHERE videos.missing = 0 AND videos.id IN ({placeholders})""", video_ids,
            ).fetchall()
            total = conn.execute("SELECT COUNT(*) FROM videos WHERE missing = 0 AND thumb_status = 'error'").fetchone()[0]
        return JSONResponse({"videos": [thumbnail_error_payload(row) for row in rows], "total": total},
                            headers={"Cache-Control": "no-store"})

    @app.get("/library", response_class=HTMLResponse)
    @app.get("/", response_class=HTMLResponse)
    async def index(request: Request):
        settings = load_settings(config_dir)
        preflight = intranet_preflight(request, settings)
        if preflight is not None:
            return preflight

        home = is_home_request(request)
        filters = None if home else read_filters(request)
        template = templates.get_template("home.html" if home else "index.html")
        context = {
            "request": request,
            "settings": settings,
            "scan_running": is_scan_running(app),
            "scan_error": app.state.manual_scan_error,
        }
        if filters is not None:
            context.update(filters=filters, view_urls=build_view_urls(filters))

        headers = {"Cache-Control": "no-store", "X-Accel-Buffering": "no", "Vary": "Accept-Encoding"}
        if accepts_gzip(request.headers):
            headers["Content-Encoding"] = "gzip"

        async def stream_page():
            # Flush navigation and preloads before waiting for the library query.
            encoder = zlib.compressobj(level=3, wbits=31) if "Content-Encoding" in headers else None
            head = template.render(context, page_part="header")
            yield encoder.compress(head.encode()) + encoder.flush(zlib.Z_SYNC_FLUSH) if encoder else head
            try:
                body = await asyncio.to_thread(render_index_content, template, context, filters)
            except Exception:
                LOGGER.exception("Page rendering failed after loading shell was sent.")
                body = templates.get_template("_loading_failure.html").render()
            if encoder:
                yield await asyncio.to_thread(encoder.compress, body.encode()) + encoder.flush()
            else:
                yield body

        return StreamingResponse(stream_page(), media_type="text/html", headers=headers)

    def render_index_content(template: Template, context: dict, filters: dict[str, str] | None) -> str:
        if filters is None:
            return template.render(context, page_part="content", home=home_content(db))

        all_rows = query_videos(db, filters)
        rows = all_rows
        timeline_has_more = False
        timeline_next_cursor = None
        if filters["view"] == "timeline" and len(all_rows) > TIMELINE_PAGE_SIZE:
            rows = all_rows[:TIMELINE_PAGE_SIZE]
            timeline_has_more = True
            timeline_next_cursor = timeline_cursor(rows[-1])
        stats = summarize_videos(all_rows)
        grouped = filters["view"] in {"timeline", "memories"}
        timeline_groups = build_timeline_groups(rows) if grouped else []
        timeline_rail = build_timeline_rail(all_rows) if grouped else []
        return template.render(
            context,
            page_part="content",
            videos=rows,
            stats=stats,
            clear_filters_url=clear_filters_url(filters),
            filter_count=sum(bool(filters[key] and filters[key] != "all") for key in ("type", "duration", "aspect", "date_from", "date_to")),
            archive_timezone=str(archive_timezone()),
            timeline_groups=timeline_groups,
            timeline_rail=timeline_rail,
            timeline_date_index=build_timeline_date_index(all_rows) if filters["view"] == "timeline" else [],
            timeline_cache=build_timeline_cache(timeline_groups, timeline_rail, filters),
            timeline_has_more=timeline_has_more,
            timeline_next_cursor=timeline_next_cursor,
            timeline_previous_cursor=timeline_cursor(rows[0]) if rows else None,
            timeline_has_newer=False,
            timeline_batch_url=build_timeline_batch_url(filters),
            folder_browser=build_folder_browser(all_rows, filters) if filters["view"] == "folders" else None,
            calendar_model=build_calendar_model(all_rows, filters) if filters["view"] == "calendar" else None,
        )

    @app.get("/timeline-batch")
    def timeline_batch(request: Request):
        settings = load_settings(config_dir)
        filters = read_filters(request)
        filters["view"] = "timeline"
        original_filters = filters.copy()
        direction = request.query_params.get("direction", "older")
        if direction not in {"older", "newer"}:
            raise HTTPException(status_code=400, detail="Invalid timeline direction")
        start_date = request.query_params.get("start_date")
        if start_date is not None:
            if direction != "older":
                raise HTTPException(status_code=400, detail="Date jumps require older direction")
            cursor = None
            if start_date != "latest":
                try:
                    datetime.strptime(start_date, "%Y-%m-%d")
                except ValueError:
                    raise HTTPException(status_code=400, detail="Invalid timeline date")
                filters["date_to"] = min(start_date, filters["date_to"]) if filters["date_to"] else start_date
        else:
            try:
                cursor = (
                    float(request.query_params["cursor_mtime"]),
                    int(request.query_params["cursor_id"]),
                )
            except (KeyError, TypeError, ValueError):
                raise HTTPException(status_code=400, detail="Invalid timeline cursor")
        rows = query_videos(db, filters, cursor=cursor, limit=TIMELINE_PAGE_SIZE + 1, direction=direction)
        has_more = len(rows) > TIMELINE_PAGE_SIZE
        page_rows = rows[:TIMELINE_PAGE_SIZE]
        if direction == "newer":
            page_rows = page_rows[::-1]
        previous_cursor = timeline_cursor(page_rows[0]) if page_rows else None
        html = templates.get_template("_timeline_batch.html").render(
            settings=settings,
            timeline_groups=build_timeline_groups(page_rows),
            timeline_gallery=True,
        )
        result = {
            "html": html,
            "has_more": has_more,
            "next_cursor": timeline_cursor(page_rows[0] if direction == "newer" else page_rows[-1])
            if has_more and page_rows else None,
            "previous_cursor": previous_cursor,
        }
        if start_date is not None:
            newer_cursor = (previous_cursor["mtime"], previous_cursor["id"]) if previous_cursor else None
            if newer_cursor is None and filters["date_to"]:
                newer_cursor = (date_boundary(filters["date_to"], next_day=True), 0)
            result["has_newer"] = bool(
                newer_cursor is not None
                and query_videos(db, original_filters, cursor=newer_cursor, limit=1, direction="newer")
            )
        return result

    @app.get("/settings", response_class=HTMLResponse)
    async def settings_page(request: Request):
        settings = load_settings(config_dir)
        with db.connect() as conn:
            cover_preview = conn.execute(
                """SELECT id, name, width, height, thumb_version, thumb_revision
                   FROM videos WHERE missing = 0 AND type = 'flat' AND thumb_status = 'ready'
                   AND thumb_path IS NOT NULL AND width > 0 AND height > 0
                   ORDER BY mtime DESC, id DESC LIMIT 1"""
            ).fetchone()
        return templates.TemplateResponse(
            request,
            "settings.html",
            {
                "settings": settings,
                "cover_preview": cover_preview,
                "scan_running": is_scan_running(app),
                "scan_error": app.state.manual_scan_error,
                "thumbnail_refresh": request.query_params.get("thumbnail_refresh"),
                "panorama_recheck": request.query_params.get("panorama_recheck"),
                "metadata_recheck": request.query_params.get("metadata_recheck"),
                "hdr_recheck": request.query_params.get("hdr_recheck"),
                "hdr_status": app.state.hdr_recheck_status,
                "portrait_refresh": request.query_params.get("portrait_refresh"),
                "portrait_status": app.state.portrait_refresh_status,
                "scrolling_refresh": request.query_params.get("scrolling_refresh"),
                "scrolling_status": app.state.scrolling_refresh_status,
            },
        )

    @app.post("/settings")
    async def update_settings(
        site_title: str = Form(...),
        video_root: str = Form(...),
        scan_interval_hours: int = Form(...),
        default_volume_percent: int = Form(...),
        backward_seek_seconds: int = Form(10),
        forward_seek_seconds: int = Form(10),
        default_flat_quality: str = Form("original"),
        default_panorama_quality: str = Form("original"),
        thumbnail_resolution: int = Form(576),
        scrolling_cover_enabled: str | None = Form(None),
        scrolling_cover_cycle_ms: int = Form(6000),
        flat_hls_encoder: str = Form("libx264_ultrafast"),
        panorama_hls_encoder: str = Form("libx264_ultrafast"),
        hls_cache_max_mb: int = Form(4096),
        stream_cache_retention_days: int = Form(7),
        show_date: str | None = Form(None),
        show_size: str | None = Form(None),
        show_duration: str | None = Form(None),
        video_extensions: str = Form(...),
        ignore_dotfiles: str | None = Form(None),
        ignore_name_patterns: str = Form(""),
        intranet_keepalive_enabled: str | None = Form(None),
        intranet_auto_redirect_enabled: str | None = Form(None),
        intranet_redirect_host: str = Form(""),
        intranet_redirect_port: str = Form(""),
        intranet_redirect_protocol: str = Form("http"),
    ):
        settings = Settings(
            site_title=site_title.strip() or "视频归档",
            video_root=video_root.strip() or "/media",
            scan_interval_hours=int(scan_interval_hours),
            default_volume_percent=clamp_percent(default_volume_percent),
            backward_seek_seconds=normalize_seek_seconds(backward_seek_seconds),
            forward_seek_seconds=normalize_seek_seconds(forward_seek_seconds),
            default_flat_quality=normalize_quality(default_flat_quality),
            default_panorama_quality=normalize_quality(default_panorama_quality),
            thumbnail_resolution=normalize_thumbnail_resolution(thumbnail_resolution),
            scrolling_cover_enabled=scrolling_cover_enabled == "on",
            scrolling_cover_cycle_ms=normalize_scrolling_cover_cycle(scrolling_cover_cycle_ms),
            flat_hls_encoder=normalize_hls_encoder(flat_hls_encoder),
            panorama_hls_encoder=normalize_hls_encoder(panorama_hls_encoder),
            hls_cache_max_mb=normalize_hls_cache_max_mb(hls_cache_max_mb),
            stream_cache_retention_days=clamp_days(stream_cache_retention_days),
            show_date=show_date == "on",
            show_size=show_size == "on",
            show_duration=show_duration == "on",
            video_extensions=normalize_extensions(video_extensions),
            ignore_dotfiles=ignore_dotfiles == "on",
            ignore_name_patterns=normalize_ignore_patterns(ignore_name_patterns),
            intranet_keepalive_enabled=intranet_keepalive_enabled == "on",
            intranet_auto_redirect_enabled=intranet_auto_redirect_enabled == "on",
            intranet_redirect_host=normalize_intranet_host(intranet_redirect_host),
            intranet_redirect_port=normalize_intranet_port(intranet_redirect_port),
            intranet_redirect_protocol=normalize_intranet_redirect_protocol(intranet_redirect_protocol),
        )
        if settings.video_root != load_settings(config_dir).video_root:
            app.state.manual_scan_error = ""
            app.state.manual_scan_partial = False
        save_settings(config_dir, settings)
        sync_settings_to_db(db, settings)
        return RedirectResponse("/settings?saved=1", status_code=303)

    @app.post("/settings/refresh-thumbnails")
    async def refresh_thumbnails():
        if is_background_busy(app):
            return RedirectResponse("/settings?thumbnail_refresh=running", status_code=303)
        settings = load_settings(config_dir)
        app.state.thumbnail_refresh_pending = True
        asyncio.create_task(run_thumbnail_refresh(app, settings))
        with db.connect() as conn:
            count = conn.execute("SELECT COUNT(*) AS count FROM videos WHERE missing = 0").fetchone()["count"]
        return RedirectResponse(f"/settings?thumbnail_refresh={count}", status_code=303)

    @app.post("/settings/refresh-portrait-thumbnails")
    async def refresh_portrait_thumbnails():
        if is_background_busy(app):
            return RedirectResponse('/settings?portrait_refresh=busy#maintenance', status_code=303)
        app.state.thumbnail_refresh_pending = True
        app.state.portrait_refresh_status = {'status': 'running', 'checked': 0, 'rebuilt': 0, 'errors': 0}
        asyncio.create_task(run_portrait_thumbnail_refresh(app, load_settings(config_dir)))
        return RedirectResponse('/settings?portrait_refresh=started#maintenance', status_code=303)

    @app.get("/settings/portrait-thumbnail-status")
    async def portrait_thumbnail_status():
        return JSONResponse(app.state.portrait_refresh_status, headers={'Cache-Control': 'no-store'})

    @app.post("/settings/generate-scrolling-thumbnails")
    async def generate_scrolling_thumbnails():
        if is_background_busy(app):
            return RedirectResponse('/settings?scrolling_refresh=busy#maintenance', status_code=303)
        app.state.thumbnail_refresh_pending = True
        app.state.scrolling_refresh_status = {'status': 'running', 'checked': 0, 'rebuilt': 0, 'errors': 0}
        asyncio.create_task(run_scrolling_thumbnail_refresh(app, load_settings(config_dir)))
        return RedirectResponse('/settings?scrolling_refresh=started#maintenance', status_code=303)

    @app.get("/settings/scrolling-thumbnail-status")
    async def scrolling_thumbnail_status():
        return JSONResponse(app.state.scrolling_refresh_status, headers={'Cache-Control': 'no-store'})

    @app.post("/settings/recheck-panorama-types")
    async def recheck_panorama_types():
        changed = await scanner.refresh_panorama_types()
        return RedirectResponse(f"/settings?panorama_recheck={changed}", status_code=303)

    @app.post("/settings/recheck-all-video-data")
    async def recheck_all_video_data():
        if is_background_busy(app):
            return RedirectResponse("/settings?metadata_recheck=running", status_code=303)
        app.state.metadata_recheck_pending = True
        asyncio.create_task(run_metadata_recheck(app))
        with db.connect() as conn:
            count = conn.execute("SELECT COUNT(*) AS count FROM videos WHERE missing = 0").fetchone()["count"]
        return RedirectResponse(f"/settings?metadata_recheck={count}", status_code=303)

    @app.post("/settings/recheck-hdr-standards")
    async def recheck_hdr_standards():
        if is_background_busy(app):
            return RedirectResponse("/settings?hdr_recheck=busy#maintenance", status_code=303)
        app.state.metadata_recheck_pending = True
        app.state.hdr_recheck_status = {"status": "running"}
        asyncio.create_task(run_hdr_recheck(app))
        return RedirectResponse("/settings?hdr_recheck=started#maintenance", status_code=303)

    @app.get("/settings/hdr-status")
    async def hdr_recheck_status():
        return JSONResponse(app.state.hdr_recheck_status, headers={"Cache-Control": "no-store"})

    @app.get("/settings/connectivity-test/ping")
    async def connectivity_ping():
        return {"ok": True, "server_time": time.time()}

    @app.get("/settings/connectivity-test/download")
    async def connectivity_download(size: int = 2 * 1024 * 1024):
        del size
        total = 2 * 1024 * 1024
        chunk = b"0" * (256 * 1024)

        def generate():
            remaining = total
            while remaining > 0:
                next_chunk = chunk[: min(len(chunk), remaining)]
                remaining -= len(next_chunk)
                yield next_chunk

        return StreamingResponse(
            generate(),
            media_type="application/octet-stream",
            headers={
                "Cache-Control": "no-store",
                "Content-Length": str(total),
                "X-Content-Type-Options": "nosniff",
            },
        )

    @app.options("/intranet/health")
    async def intranet_health_options():
        return Response(status_code=204, headers=INTRANET_HEALTH_HEADERS)

    @app.options("/intranet/health.gif")
    async def intranet_health_gif_options():
        return Response(status_code=204, headers=INTRANET_HEALTH_HEADERS)

    @app.get("/intranet/health")
    async def intranet_health():
        return JSONResponse({"ok": True, "service": "videorecback"}, headers=INTRANET_HEALTH_HEADERS)

    @app.get("/intranet/health.gif")
    async def intranet_health_gif():
        return Response(INTRANET_HEALTH_GIF, media_type="image/gif", headers=INTRANET_HEALTH_HEADERS)

    @app.get("/intranet/probe", response_class=HTMLResponse)
    async def intranet_probe(request: Request, nonce: str = "", opener_origin: str = ""):
        normalized_origin = normalize_opener_origin(opener_origin)
        if not INTRANET_PROBE_NONCE_PATTERN.fullmatch(nonce) or not normalized_origin:
            raise HTTPException(status_code=400, detail="Invalid intranet probe request")
        return templates.TemplateResponse(
            request,
            "intranet_probe.html",
            {"nonce": nonce, "opener_origin": normalized_origin},
            headers={
                "Cache-Control": "no-store",
                "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
                "Referrer-Policy": "no-referrer",
                "X-Content-Type-Options": "nosniff",
            },
        )

    @app.post("/scan")
    async def trigger_scan(request: Request):
        busy = (
            is_scan_running(app)
            or bool(getattr(app.state, "thumbnail_refresh_pending", False))
            or bool(getattr(app.state, "metadata_recheck_pending", False))
        )
        if not busy:
            settings = load_settings(config_dir)
            app.state.manual_scan_error = ""
            app.state.manual_scan_partial = False
            app.state.manual_scan_pending = True
            asyncio.create_task(run_manual_scan(app, settings))
        if "application/json" in request.headers.get("accept", ""):
            return JSONResponse({"ok": True, "started": not busy, "scanning": is_scan_running(app)})
        return_url = "/library?scan=running"
        try:
            referer = urlsplit(request.headers.get("referer", ""))
            if referer.netloc == request.url.netloc and referer.path in {"/", "/library"}:
                target = request.url.replace(path=referer.path, query=referer.query).include_query_params(scan="running")
                return_url = f"{target.path}?{target.query}"
        except ValueError:
            pass
        return RedirectResponse(return_url, status_code=303)

    @app.get("/scan/status")
    async def scan_status():
        pending_media = scanner.pending_media_jobs()
        indexing = bool(getattr(app.state, "manual_scan_pending", False) or scanner.is_running)
        processing_media = bool(scanner.is_processing_media or pending_media > 0)
        return {
            "scanning": indexing or processing_media,
            "indexing": indexing,
            "processing_media": processing_media,
            "pending_media": pending_media,
            "error": app.state.manual_scan_error,
            "partial": app.state.manual_scan_partial,
        }

    @app.post("/scan-queue")
    async def queue_incremental_scan(
        path: str = Form(...),
        action: str = Form("upsert"),
    ):
        clean_path = path.strip()
        if not clean_path:
            raise HTTPException(status_code=400, detail="Path is required")
        if action not in {"upsert", "delete"}:
            raise HTTPException(status_code=400, detail="Invalid scan action")
        await scanner.enqueue(clean_path, action)
        summary = await scanner.process_queue(load_settings(config_dir), limit=25)
        return {
            "queued": clean_path,
            "action": action,
            "seen": summary.seen,
            "indexed": summary.indexed,
            "deleted": summary.deleted,
            "skipped": summary.skipped,
            "errors": summary.errors,
        }

    @app.get("/video/{video_id}", response_class=HTMLResponse)
    async def video_detail(request: Request, video_id: int):
        settings = load_settings(config_dir)
        video = get_video(db, video_id)
        return templates.TemplateResponse(
            request,
            "detail.html",
            {"video": video, "settings": settings, "scan_running": is_scan_running(app),
             "scan_error": app.state.manual_scan_error,
             "return_url": safe_return_url(request.query_params.get("return", ""))},
        )

    @app.post("/video/{video_id}/type")
    async def update_video_type(video_id: int, video_type: str = Form(...), return_url: str = Form("")):
        if video_type not in {"flat", "panorama"}:
            raise HTTPException(status_code=400, detail="Invalid video type")
        if not await scanner.update_video_type(video_id, video_type, load_settings(config_dir)):
            raise HTTPException(status_code=404, detail="Video not found")
        LOGGER.info("Video %s type changed to %s; rebuilding only this thumbnail, no full scan.", video_id, video_type)
        location = f"/video/{video_id}"
        if return_url:
            location += "?" + urlencode({"return": safe_return_url(return_url), "saved": "1"})
        return RedirectResponse(location, status_code=303)

    @app.post("/video/{video_id}/favorite")
    async def update_video_favorite(video_id: int, favorite: int = Form(...)):
        try:
            next_value = 1 if int(favorite) else 0
        except (TypeError, ValueError) as exc:
            raise HTTPException(status_code=400, detail="Invalid favorite value") from exc
        with db.connect() as conn:
            result = conn.execute(
                """
                UPDATE videos
                SET favorite = ?, updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                (next_value, video_id),
            )
            if result.rowcount == 0:
                raise HTTPException(status_code=404, detail="Video not found")
        return {"ok": True, "favorite": bool(next_value)}

    @app.post("/video/{video_id}/participation")
    async def update_video_participation(
        video_id: int,
        exclude_random: int = Form(...),
        exclude_memories: int | None = Form(None),
    ):
        if exclude_random not in {0, 1} or exclude_memories not in {None, 0, 1}:
            raise HTTPException(status_code=400, detail="Invalid participation value")
        with db.connect() as conn:
            result = conn.execute(
                """
                UPDATE videos SET exclude_random = ?,
                    exclude_memories = COALESCE(?, exclude_memories), updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                (exclude_random, exclude_memories, video_id),
            )
            if result.rowcount == 0:
                raise HTTPException(status_code=404, detail="Video not found")
            row = conn.execute(
                "SELECT exclude_random, exclude_memories FROM videos WHERE id = ?", (video_id,)
            ).fetchone()
        return {
            "ok": True,
            "exclude_random": bool(row["exclude_random"]),
            "exclude_memories": bool(row["exclude_memories"]),
        }

    @app.get("/video/{video_id}/download")
    async def download_video(video_id: int, quality: str = "original"):
        video = await asyncio.to_thread(get_video, db, video_id)
        stream_path = await asyncio.to_thread(resolve_stream_path, video, data_dir, quality)
        if not stream_path.is_file():
            raise HTTPException(status_code=404, detail="Video file is missing")
        labels = {"ultra": "超清", "low": "高清", "high": "流畅"}
        filename = (
            Path(video["path"]).name if quality == "original"
            else f"{Path(video['name']).stem}-{labels[quality]}.mp4"
        )
        return FileResponse(
            stream_path,
            filename=filename,
            media_type="video/mp4" if quality != "original" else None,
            headers={"Cache-Control": "private, no-store"},
        )

    def render_player(request: Request, video, return_url: str, *, random_start: float | None = None):
        return templates.TemplateResponse(
            request,
            "play.html",
            {
                "video": video,
                "settings": load_settings(config_dir),
                "playback_document": True,
                "embed": random_start is None and request.query_params.get("embed") == "1",
                "return_url": return_url,
                "random_start": random_start,
            },
            headers={"Cache-Control": "private, no-store" if random_start is not None else "private, no-cache"},
        )

    @app.get("/video/{video_id}/play", response_class=HTMLResponse)
    def play_page(request: Request, video_id: int):
        target = request.query_params.get("return")
        return render_player(request, ensure_tenbit_status(db, video_id), safe_return_url(target) if target else "")

    @app.get("/random", response_class=HTMLResponse)
    def random_page(request: Request, exclude: int | None = None, previous: int | None = None, at: float | None = None):
        target = safe_return_url(request.query_params.get("return") or "/")
        if urlsplit(target).path == "/random":
            target = "/"
        if exclude is not None and not 0 < exclude <= 2**63 - 1:
            exclude = None
        if previous is not None and not 0 < previous <= 2**63 - 1:
            previous = None
        # A stale scan may still list a removed file. Retry distinct picks
        # without walking the whole share when a NAS mount is offline.
        unavailable = []
        for _ in range(4):
            video = random_playback_video(db, exclude, previous, unavailable)
            if video is None:
                break
            video_id = video["id"]
            unavailable.append(video_id)
            try:
                if not Path(video["path"]).is_file():
                    continue
            except OSError:
                continue
            if video["is_10bit"] is None or not video["duration_seconds"]:
                try:
                    video = ensure_tenbit_status(db, video_id, require_duration=True)
                except HTTPException as error:
                    if error.status_code != 404:
                        raise
                    continue
                if video["missing"] or video["exclude_random"]:
                    continue
            resume = video_id == previous and at is not None and 0 <= at <= 1
            return render_player(request, video, target, random_start=at if resume else random.random())
        return templates.TemplateResponse(
            request, "random_empty.html",
            {"settings": load_settings(config_dir), "return_url": target, "unavailable": bool(unavailable),
             "scan_running": is_scan_running(app), "scan_error": app.state.manual_scan_error},
            headers={"Cache-Control": "private, no-store"},
        )

    @app.get("/media/{video_id}")
    async def media(request: Request, video_id: int, quality: str = "original"):
        video = await asyncio.to_thread(ensure_tenbit_status, db, video_id)
        stream_path = await asyncio.to_thread(resolve_stream_path, video, data_dir, quality)
        media_type = "video/mp4" if quality != "original" else None
        return await asyncio.to_thread(build_range_response, request, stream_path, media_type=media_type)

    @app.get("/media/{video_id}/playback-info")
    async def playback_info(video_id: int):
        video = await asyncio.to_thread(get_video, db, video_id)
        color = await asyncio.to_thread(get_transcode_color, Path(video["path"]))
        return JSONResponse({"hdr": color.hdr, "format": color.output_format, "note": color.note,
                             "duration_seconds": video["duration_seconds"]},
                            headers={"Cache-Control": "no-store"})

    @app.get("/media/{video_id}/hls/{quality}/{start_ms}/index.m3u8")
    async def hls_playlist(video_id: int, quality: str, start_ms: int):
        video = await asyncio.to_thread(ensure_tenbit_status, db, video_id)
        settings = load_settings(config_dir)
        playlist = await asyncio.to_thread(
            resolve_hls_playlist,
            video,
            data_dir,
            quality,
            start_ms,
            hls_encoder_for_video(settings, video),
            settings.hls_cache_max_mb,
        )
        return FileResponse(
            playlist,
            media_type="application/vnd.apple.mpegurl",
            headers={"Cache-Control": "no-cache"},
        )

    @app.get("/media/{video_id}/hls/{quality}/{start_ms}/{segment}")
    async def hls_segment(video_id: int, quality: str, start_ms: int, segment: str):
        video = get_video(db, video_id)
        settings = load_settings(config_dir)
        path = await asyncio.to_thread(
            resolve_hls_segment,
            video,
            data_dir,
            quality,
            start_ms,
            segment,
            hls_encoder_for_video(settings, video),
        )
        playlist = path.suffix == ".m3u8"
        media_type = "application/vnd.apple.mpegurl" if playlist else "video/mp2t" if path.suffix == ".ts" else "video/mp4"
        return FileResponse(path, media_type=media_type,
                            headers={"Cache-Control": "no-cache" if playlist else "public, max-age=86400"})

    @app.post("/media/{video_id}/hls/{quality}/{start_ms}/heartbeat")
    async def hls_heartbeat(video_id: int, quality: str, start_ms: int):
        video = get_video(db, video_id)
        settings = load_settings(config_dir)
        await asyncio.to_thread(record_hls_heartbeat, video, data_dir, quality, start_ms, hls_encoder_for_video(settings, video))
        return {"ok": True}

    @app.post("/media/{video_id}/hls/{quality}/{start_ms}/stop")
    async def hls_stop(video_id: int, quality: str, start_ms: int):
        video = get_video(db, video_id)
        settings = load_settings(config_dir)
        await asyncio.to_thread(stop_hls_transcode, video, data_dir, quality, start_ms, hls_encoder_for_video(settings, video))
        return {"ok": True}

    @app.get("/scrolling-thumb/{video_id}.webp")
    def scrolling_thumb(video_id: int):
        video = get_video(db, video_id)
        sequence_path = data_dir / "cache" / f"{video_id}-scrolling.webp"
        if video["type"] != "flat" or video["thumb_status"] != "ready":
            raise HTTPException(status_code=404, detail="Scrolling thumbnail is not ready", headers={"Cache-Control": "no-store"})
        # A dedicated refresh leaves the main cover revision unchanged.
        return FileResponse(sequence_path, media_type="image/webp", headers={"Cache-Control": "no-cache"},
                            stat_result=thumbnail_stat(sequence_path))

    @app.get("/thumb/{video_id}.webp")
    async def thumb(request: Request, video_id: int, preview: int = 0):
        video = await asyncio.to_thread(get_video, db, video_id)
        thumb_path = video["thumb_path"]
        if video["thumb_status"] != "ready" or not thumb_path:
            raise HTTPException(status_code=404, detail="Thumbnail is not ready")
        selected_path = Path(thumb_path)
        file_stat = await asyncio.to_thread(thumbnail_stat, selected_path)
        if preview:
            preview_path = data_dir / "cache" / f"{video_id}-preview.webp"
            if not preview_path.exists():
                async with app.state.preview_thumbnail_lock:
                    if not preview_path.exists():
                        try:
                            await asyncio.to_thread(generate_preview_thumbnail, selected_path, preview_path)
                        except OSError:
                            LOGGER.exception("Preview thumbnail generation failed for video %s.", video_id)
            if preview_path.exists():
                selected_path = preview_path
                file_stat = await asyncio.to_thread(thumbnail_stat, selected_path)
        return FileResponse(
            selected_path,
            media_type="image/webp",
            stat_result=file_stat,
            headers={"Cache-Control": "public, max-age=31536000, immutable"
                     if request.query_params.get('r') == str(video['thumb_revision']) else "no-cache"},
        )

    return app


async def background_maintenance(app: FastAPI) -> None:
    auto_scan_disabled_logged = False
    while True:
        settings = load_settings(app.state.config_dir)
        await app.state.scanner.process_queue(settings)
        if settings.scan_interval_hours <= 0:
            if not auto_scan_disabled_logged:
                LOGGER.info("Automatic full scan is disabled; interval=%s, no root scan will run.", settings.scan_interval_hours)
                auto_scan_disabled_logged = True
            await asyncio.sleep(300)
            continue

        auto_scan_disabled_logged = False
        remaining_sleep = settings.scan_interval_hours * 3600
        while remaining_sleep > 0:
            await asyncio.sleep(remaining_sleep)
            remaining_sleep = 0
            settings = load_settings(app.state.config_dir)
            if settings.scan_interval_hours <= 0:
                LOGGER.info("Automatic full scan was disabled before scheduled run; skipping root scan.")
                break
        if settings.scan_interval_hours <= 0:
            continue
        LOGGER.info("Running scheduled full scan for root %s.", settings.video_root)
        await app.state.scanner.scan(settings)


async def background_media_worker(app: FastAPI) -> None:
    while True:
        if getattr(app.state, "manual_scan_pending", False) or getattr(app.state, "thumbnail_refresh_pending", False):
            await asyncio.sleep(0.25)
            continue
        settings = load_settings(app.state.config_dir)
        try:
            summary = await app.state.scanner.process_media_jobs(settings)
        except Exception:
            LOGGER.exception("Background media job failed unexpectedly.")
            await asyncio.sleep(2.0)
            continue
        if not summary.seen:
            await asyncio.sleep(2.0)


def is_scan_running(app: FastAPI) -> bool:
    scanner = app.state.scanner
    return bool(
        getattr(app.state, "manual_scan_pending", False)
        or getattr(scanner, "is_running", False)
        or getattr(scanner, "is_processing_media", False)
        or scanner.pending_media_jobs() > 0
    )


def is_background_busy(app: FastAPI) -> bool:
    scanner = app.state.scanner
    return (
        is_scan_running(app)
        or bool(getattr(scanner, "is_processing_media", False))
        or scanner.pending_media_jobs() > 0
        or bool(getattr(app.state, "thumbnail_refresh_pending", False))
        or bool(getattr(app.state, "metadata_recheck_pending", False))
    )


async def run_manual_scan(app: FastAPI, settings: Settings) -> None:
    try:
        summary = await app.state.scanner.scan(settings)
        app.state.manual_scan_error = summary.error
        app.state.manual_scan_partial = bool(summary.error and summary.indexed)
    except Exception:
        LOGGER.exception("Manual scan failed.")
        app.state.manual_scan_error = "扫描未完成。请检查视频目录及读取权限后重试。"
    finally:
        app.state.manual_scan_pending = False


async def run_thumbnail_refresh(app: FastAPI, settings: Settings) -> None:
    try:
        await app.state.scanner.refresh_all_thumbnails(settings)
    except Exception:
        LOGGER.exception("Thumbnail refresh failed.")
    finally:
        app.state.thumbnail_refresh_pending = False


async def run_portrait_thumbnail_refresh(app: FastAPI, settings: Settings) -> None:
    def progress(summary, total):
        app.state.portrait_refresh_status = {'status': 'running', 'checked': summary.seen,
            'rebuilt': summary.indexed, 'errors': summary.errors, 'total': total}
    try:
        summary = await app.state.scanner.rebuild_portrait_thumbnails(settings, progress)
        app.state.portrait_refresh_status = {'status': 'complete', 'checked': summary.seen,
            'rebuilt': summary.indexed, 'errors': summary.errors, 'skipped': summary.skipped}
    except Exception:
        LOGGER.exception('Portrait thumbnail refresh failed.')
        app.state.portrait_refresh_status = {**app.state.portrait_refresh_status, 'status': 'failed'}
    finally:
        app.state.thumbnail_refresh_pending = False


async def run_scrolling_thumbnail_refresh(app: FastAPI, settings: Settings) -> None:
    def progress(summary, total):
        app.state.scrolling_refresh_status = {'status': 'running', 'checked': summary.seen,
            'rebuilt': summary.indexed, 'errors': summary.errors, 'total': total}
    try:
        summary = await app.state.scanner.rebuild_scrolling_thumbnails(settings, progress)
        app.state.scrolling_refresh_status = {'status': 'complete', 'checked': summary.seen,
            'rebuilt': summary.indexed, 'errors': summary.errors, 'skipped': summary.skipped}
    except Exception:
        LOGGER.exception('Scrolling thumbnail refresh failed.')
        app.state.scrolling_refresh_status = {**app.state.scrolling_refresh_status, 'status': 'failed'}
    finally:
        app.state.thumbnail_refresh_pending = False


async def run_metadata_recheck(app: FastAPI) -> None:
    try:
        await app.state.scanner.recheck_all_video_metadata()
    except Exception:
        LOGGER.exception("Video metadata recheck failed.")
    finally:
        app.state.metadata_recheck_pending = False


async def run_hdr_recheck(app: FastAPI) -> None:
    try:
        summary = await app.state.scanner.recheck_all_video_metadata(hdr_only=True)
        app.state.hdr_recheck_status = {
            "status": "complete", "checked": summary.indexed, "errors": summary.errors,
        }
    except Exception:
        LOGGER.exception("HDR standards recheck failed.")
        app.state.hdr_recheck_status = {"status": "failed"}
    finally:
        app.state.metadata_recheck_pending = False


def sync_settings_to_db(db: Database, settings: Settings) -> None:
    db.sync_settings(
        {
            "site_title": settings.site_title,
            "video_root": settings.video_root,
            "scan_interval_hours": settings.scan_interval_hours,
            "default_volume_percent": settings.default_volume_percent,
            "backward_seek_seconds": settings.backward_seek_seconds,
            "forward_seek_seconds": settings.forward_seek_seconds,
            "default_flat_quality": settings.default_flat_quality,
            "default_panorama_quality": settings.default_panorama_quality,
            "thumbnail_resolution": settings.thumbnail_resolution,
            "scrolling_cover_enabled": int(settings.scrolling_cover_enabled),
            "scrolling_cover_cycle_ms": settings.scrolling_cover_cycle_ms,
            "flat_hls_encoder": settings.flat_hls_encoder,
            "panorama_hls_encoder": settings.panorama_hls_encoder,
            "hls_cache_max_mb": settings.hls_cache_max_mb,
            "stream_cache_retention_days": settings.stream_cache_retention_days,
            "show_date": int(settings.show_date),
            "show_size": int(settings.show_size),
            "show_duration": int(settings.show_duration),
            "video_extensions": ",".join(settings.video_extensions),
            "ignore_dotfiles": int(settings.ignore_dotfiles),
            "ignore_name_patterns": ",".join(settings.ignore_name_patterns),
            "intranet_keepalive_enabled": int(settings.intranet_keepalive_enabled),
            "intranet_auto_redirect_enabled": int(settings.intranet_auto_redirect_enabled),
            "intranet_redirect_host": settings.intranet_redirect_host,
            "intranet_redirect_port": settings.intranet_redirect_port,
            "intranet_redirect_protocol": settings.intranet_redirect_protocol,
        }
    )
    with db.connect() as conn:
        conn.execute("DELETE FROM app_settings WHERE key IN ('hls_encoder', 'intranet_probe_host', 'scrolling_cover_interval_ms')")


def hls_encoder_for_video(settings: Settings, video) -> str:
    try:
        video_type = video["type"]
    except (KeyError, TypeError):
        video_type = getattr(video, "type", "flat")
    if video_type == "panorama":
        return settings.panorama_hls_encoder
    return settings.flat_hls_encoder


def get_video(db: Database, video_id: int):
    with db.connect() as conn:
        row = conn.execute("SELECT * FROM videos WHERE id = ?", (video_id,)).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Video not found")
    return row


def thumbnail_stat(path: Path) -> os.stat_result:
    try:
        info = path.stat()
    except (FileNotFoundError, NotADirectoryError) as exc:
        raise HTTPException(status_code=404, detail="Thumbnail is not ready", headers={"Cache-Control": "no-store"}) from exc
    if not stat.S_ISREG(info.st_mode):
        raise HTTPException(status_code=404, detail="Thumbnail is not ready", headers={"Cache-Control": "no-store"})
    return info


def ensure_tenbit_status(db: Database, video_id: int, *, require_duration: bool = False):
    video = get_video(db, video_id)
    if video["is_10bit"] is not None and (not require_duration or (video["duration_seconds"] or 0) > 0):
        return video
    try:
        probe = probe_video(Path(video["path"]))
    except (VideoToolError, OSError):
        return video
    is_10bit = is_tenbit_depth(probe.bit_depth) or 0
    with db.connect() as conn:
        conn.execute(
            """
            UPDATE videos
            SET duration_seconds = COALESCE(?, duration_seconds),
                width = COALESCE(?, width),
                height = COALESCE(?, height),
                aspect_ratio = COALESCE(?, aspect_ratio),
                bit_depth = ?,
                is_10bit = ?,
                video_codec = COALESCE(?, video_codec),
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            """,
            (
                probe.duration_seconds,
                probe.width,
                probe.height,
                calculate_aspect_ratio(probe.width, probe.height),
                probe.bit_depth,
                is_10bit,
                probe.codec_name,
                video_id,
            ),
        )
    return get_video(db, video_id)


def thumbnail_error_payload(row) -> dict:
    result = dict(row)
    result.update(describe_thumbnail_error(result.get("thumb_error")))
    failed_at = result.get("thumb_failed_at")
    if failed_at:
        result["failed_at_label"] = datetime.fromisoformat(failed_at).replace(tzinfo=timezone.utc).astimezone(archive_timezone()).strftime("%Y-%m-%d %H:%M")
    else:
        result["failed_at_label"] = "此前失败，时间未记录"
    return result


def clear_filters_url(filters: dict[str, str]) -> str:
    values = {key: filters[key] for key in ("view", "folder", "calendar_zoom", "calendar_year", "calendar_month") if filters.get(key)}
    return "/?" + urlencode(values)


def safe_return_url(value: str) -> str:
    try:
        parsed = urlsplit(value)
    except ValueError:
        return "/library"
    if parsed.scheme or parsed.netloc or not value.startswith("/") or value.startswith("//") or "\\" in value or any(ord(char) < 32 for char in value):
        return "/library"
    return value


def valid_date(value: str) -> str:
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        return ""
    try:
        date_boundary(value, next_day=True)
    except (ValueError, OverflowError):
        return ""
    return value


def read_filters(request: Request) -> dict[str, str]:
    params = request.query_params
    view = (
        params.get("view", "timeline")
        if params.get("view", "timeline") in {"timeline", "folders", "calendar", "favorites", "memories"}
        else "timeline"
    )
    requested_zoom = params.get("calendar_zoom")
    calendar_zoom = requested_zoom if requested_zoom in {"year", "month", "day"} else "year"
    calendar_year = params.get("calendar_year", "").strip()
    calendar_month = params.get("calendar_month", "").strip()
    date_from = params.get("date_from", "").strip()
    date_to = params.get("date_to", "").strip()
    return {
        "view": view,
        "type": params.get("type", "all") if params.get("type", "all") in {"all", "flat", "panorama"} else "all",
        "duration": params.get("duration", "all") if params.get("duration", "all") in {"all", "short", "medium", "long"} else "all",
        "aspect": params.get("aspect", "all") if params.get("aspect", "all") in {"all", "wide", "vertical", "square"} else "all",
        "folder": params.get("folder", "").strip("/"),
        "calendar_zoom": calendar_zoom,
        "calendar_year": calendar_year if calendar_year.isdigit() and len(calendar_year) == 4 and 1 <= int(calendar_year) <= 9998 else "",
        "calendar_month": calendar_month if calendar_month.isdigit() and 1 <= int(calendar_month) <= 12 else "",
        "date_from": valid_date(date_from),
        "date_to": valid_date(date_to),
        "q": params.get("q", "").strip(),
    }


def query_videos(
    db: Database,
    filters: dict[str, str],
    cursor: tuple[float, int] | None = None,
    limit: int | None = None,
    *,
    direction: str = "older",
):
    if direction not in {"older", "newer"}:
        raise ValueError("Invalid timeline direction")
    clauses = ["missing = 0"]
    values: list[object] = []
    if filters["type"] != "all":
        clauses.append("type = ?")
        values.append(filters["type"])
    if filters["duration"] == "short":
        clauses.append("duration_seconds IS NOT NULL AND duration_seconds < 60")
    elif filters["duration"] == "medium":
        clauses.append("duration_seconds IS NOT NULL AND duration_seconds >= 60 AND duration_seconds < 600")
    elif filters["duration"] == "long":
        clauses.append("duration_seconds IS NOT NULL AND duration_seconds >= 600")
    if filters["aspect"] == "wide":
        clauses.append("aspect_ratio IS NOT NULL AND aspect_ratio >= 1.4")
    elif filters["aspect"] == "vertical":
        clauses.append("aspect_ratio IS NOT NULL AND aspect_ratio < 0.8")
    elif filters["aspect"] == "square":
        clauses.append("aspect_ratio IS NOT NULL AND aspect_ratio >= 0.8 AND aspect_ratio < 1.4")
    if filters["view"] == "folders" and filters.get("folder"):
        folder = filters["folder"].strip("/")
        prefix = folder + "/"
        clauses.append("(trim(folder, '/') = ? OR substr(trim(folder, '/'), 1, ?) = ?)")
        values.extend([folder, len(prefix), prefix])
    if filters["view"] == "favorites":
        clauses.append("favorite = 1")
    if filters["view"] == "memories":
        month_day, year_start = memory_date_values()
        clauses.append("exclude_memories = 0")
        clauses.append("mtime < ? AND archive_date(mtime, '%m-%d') = ?")
        values.extend([year_start, month_day])
    if filters["q"]:
        clauses.append("(name LIKE ? ESCAPE '\\' OR folder LIKE ? ESCAPE '\\' OR relative_path LIKE ? ESCAPE '\\')")
        literal = filters['q'].replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        like = f"%{literal}%"
        values.extend([like, like, like])
    if filters.get("date_from"):
        clauses.append("mtime >= ?")
        values.append(date_boundary(filters["date_from"]))
    if filters.get("date_to"):
        clauses.append("mtime < ?")
        values.append(date_boundary(filters["date_to"], next_day=True))
    if filters["view"] == "calendar" and filters["calendar_year"]:
        year_start = date_boundary(f"{int(filters['calendar_year']):04d}-01-01")
        year_end = date_boundary(f"{int(filters['calendar_year']) + 1:04d}-01-01")
        clauses.append("mtime >= ? AND mtime < ?")
        values.extend([year_start, year_end])
        if filters["calendar_month"]:
            year = int(filters["calendar_year"])
            month = int(filters["calendar_month"])
            next_year = year + 1 if month == 12 else year
            next_month = 1 if month == 12 else month + 1
            month_start = date_boundary(f"{year:04d}-{month:02d}-01")
            month_end = date_boundary(f"{next_year:04d}-{next_month:02d}-01")
            clauses.append("mtime >= ? AND mtime < ?")
            values.extend([month_start, month_end])
    if cursor is not None:
        comparison = ">" if direction == "newer" else "<"
        clauses.append(f"(mtime {comparison} ? OR (mtime = ? AND id {comparison} ?))")
        values.extend([cursor[0], cursor[0], cursor[1]])

    order = "ASC" if direction == "newer" else "DESC"
    sql = f"""
        SELECT *,
            archive_date(mtime, 'timeline-%Y-%m-%d') AS timeline_day_anchor
        FROM videos
        WHERE {' AND '.join(clauses)}
        ORDER BY mtime {order}, id {order}
    """
    if limit is not None:
        sql += " LIMIT ?"
        values.append(max(1, int(limit)))
    with db.connect() as conn:
        return conn.execute(sql, values).fetchall()


def timeline_cursor(row) -> dict[str, int | float]:
    return {"mtime": float(row["mtime"]), "id": int(row["id"])}


def build_timeline_batch_url(filters: dict[str, str]) -> str:
    values = {
        key: value
        for key, value in filters.items()
        if value and value != "all" and key not in {"folder", "calendar_zoom", "calendar_year", "calendar_month"}
    }
    values["view"] = "timeline"
    return "/timeline-batch?" + urlencode(values)


def build_view_urls(filters: dict[str, str]) -> dict[str, str]:
    urls: dict[str, str] = {}
    for view in ("timeline", "folders", "calendar", "favorites"):
        next_filters = {
            key: value
            for key, value in filters.items()
            if value and value != "all" and key not in {"folder", "calendar_zoom", "calendar_year", "calendar_month"}
        }
        next_filters["view"] = view
        urls[view] = "/?" + urlencode(next_filters)
    return urls


def summarize_videos(rows) -> dict[str, int]:
    return {
        "total": len(rows),
        "flat": sum(1 for row in rows if row["type"] == "flat"),
        "panorama": sum(1 for row in rows if row["type"] == "panorama"),
    }


def timeline_group_config(rows) -> tuple[str, str, str, str]:
    return "month", "%Y-%m", "%Y年%m月", "timeline-%Y-%m"


def build_timeline_groups(rows):
    granularity, key_format, label_format, anchor_format = timeline_group_config(rows)

    groups: dict[str, dict[str, object]] = {}
    for row in rows:
        date = archive_datetime(row["mtime"])
        key = date.strftime(key_format)
        label = date.strftime(label_format)
        day_key = date.strftime("%Y-%m-%d")
        entry = groups.setdefault(
            key,
            {
                "key": key,
                "label": label,
                "granularity": granularity,
                "year": date.year,
                "quarter": (date.month - 1) // 3 + 1,
                "month": date.month,
                "day": date.day,
                "anchor": date.strftime(anchor_format),
                "day_groups": {},
                "videos": [],
            },
        )
        entry["videos"].append(row)
        day_entry = entry["day_groups"].setdefault(
            day_key,
            {
                "key": day_key,
                "anchor": f"timeline-{date:%Y-%m-%d}",
                "label": date.strftime("%m月%d日"),
                "year": date.year,
                "month": date.month,
                "day": date.day,
                "videos": [],
            },
        )
        day_entry["videos"].append(row)
    result = list(groups.values())
    for group in result:
        group["day_groups"] = list(group["day_groups"].values())
    return result


def group_by_date(rows):
    return build_timeline_groups(rows)


def build_timeline_date_index(rows) -> list[dict[str, str | int]]:
    dates: dict[str, dict[str, int]] = {}
    for row in rows:
        date = archive_datetime(row["mtime"]).date().isoformat()
        entry = dates.setdefault(date, {"count": 0, "favorite_count": 0})
        entry["count"] += 1
        if "favorite" in row.keys() and row["favorite"]:
            entry["favorite_count"] += 1
    return [{"date": date, **dates[date]} for date in sorted(dates, reverse=True)]


def build_timeline_rail(rows) -> list[dict[str, object]]:
    day_counts: dict[tuple[int, int, int], int] = defaultdict(int)
    month_counts: dict[tuple[int, int], int] = defaultdict(int)
    year_counts: dict[int, int] = defaultdict(int)
    target_anchors: dict[tuple[str, tuple[int, ...]], tuple[float, str]] = {}

    def set_target(kind: str, key: tuple[int, ...], timestamp: float, date: datetime) -> None:
        target_key = (kind, key)
        if kind == "day":
            anchor = f"#timeline-{date:%Y-%m-%d}"
        elif kind == "month":
            anchor = f"#timeline-{date:%Y-%m}"
        else:
            anchor = f"#timeline-{date:%Y-%m}"
        if target_key not in target_anchors or timestamp > target_anchors[target_key][0]:
            target_anchors[target_key] = (timestamp, anchor)

    def target(kind: str, key: tuple[int, ...], fallback: str) -> str:
        return target_anchors.get((kind, key), (0, fallback))[1]

    for row in rows:
        date = archive_datetime(row["mtime"])
        year = date.year if date.year >= TIMELINE_MIN_YEAR else TIMELINE_MIN_YEAR
        month = date.month if date.year >= TIMELINE_MIN_YEAR else 1
        day = date.day if date.year >= TIMELINE_MIN_YEAR else 1
        timestamp = float(row["mtime"])
        day_key = (year, month, day)
        month_key = (year, month)
        day_counts[day_key] += 1
        month_counts[month_key] += 1
        year_counts[year] += 1
        set_target("day", day_key, timestamp, date)
        set_target("month", month_key, timestamp, date)
        set_target("year", (year,), timestamp, date)

    if not year_counts:
        return []

    result: list[dict[str, object]] = []
    years = sorted(year_counts, reverse=True)
    for year in years:
        marks = [
            {
                "kind": "year",
                "year": year,
                "month": 1,
                "day": 1,
                "period": f"{year}",
                "label": f"{year}",
                "count": year_counts[year],
                "href": f"#timeline-{year}",
                "target": target("year", (year,), f"#timeline-{year}"),
            }
        ]
        for key in sorted((key for key in month_counts if key[0] == year), reverse=True):
            y, month = key
            marks.append(
                {
                    "kind": "month",
                    "year": y,
                    "month": month,
                    "day": 1,
                    "period": f"{y}-{month:02d}",
                    "label": f"{month}月",
                    "count": month_counts[key],
                    "href": f"#timeline-{y}-{month:02d}",
                    "target": target("month", key, f"#timeline-{y}-{month:02d}"),
                }
            )
        for key in sorted((key for key in day_counts if key[0] == year), reverse=True):
            y, month, day = key
            marks.append(
                {
                    "kind": "day",
                    "year": y,
                    "month": month,
                    "day": day,
                    "period": f"{y}-{month:02d}-{day:02d}",
                    "label": "2010前" if y == TIMELINE_MIN_YEAR and month == 1 and day == 1 else f"{month}/{day}",
                    "count": day_counts[key],
                    "href": f"#timeline-{y}-{month:02d}-{day:02d}",
                    "target": target("day", key, f"#timeline-{y}-{month:02d}-{day:02d}"),
                }
            )
        marks.sort(key=lambda item: (item["year"], item["month"], item["day"], {"day": 3, "month": 2, "year": 1}[item["kind"]]), reverse=True)
        result.append({"year": year, "marks": marks})
    return result


def build_timeline_cache(groups, rail, filters: dict[str, str]) -> dict[str, object]:
    del rail
    return {
        "filters": {
            "view": filters.get("view", "timeline"),
            "type": filters.get("type", "all"),
            "duration": filters.get("duration", "all"),
            "aspect": filters.get("aspect", "all"),
            "date_from": filters.get("date_from", ""),
            "date_to": filters.get("date_to", ""),
            "q": filters.get("q", ""),
        },
        "groups": [
            {
                "key": group["key"],
                "anchor": group["anchor"],
                "label": group["label"],
                "granularity": group["granularity"],
                "year": group["year"],
                "month": group["month"],
                "day": group["day"],
                "count": len(group["videos"]),
                "days": [
                    {
                        "anchor": day["anchor"],
                        "label": day["label"],
                        "year": day["year"],
                        "month": day["month"],
                        "day": day["day"],
                        "count": len(day["videos"]),
                    }
                    for day in group["day_groups"]
                ],
            }
            for group in groups
        ],
    }


def build_folder_browser(rows, filters: dict[str, str]) -> dict[str, object]:
    current = filters.get("folder", "").strip("/")
    current_prefix = f"{current}/" if current else ""
    child_dirs: dict[str, dict[str, object]] = {}
    files: list = []
    for row in rows:
        folder = (row["folder"] or "").strip("/")
        if folder == current:
            files.append(row)
            continue
        if current and not folder.startswith(current_prefix):
            continue
        remainder = folder[len(current_prefix):] if current_prefix else folder
        if not remainder:
            continue
        child_name = remainder.split("/", 1)[0]
        child_path = f"{current_prefix}{child_name}".strip("/")
        entry = child_dirs.setdefault(
            child_path,
            {
                "name": child_name,
                "path": child_path,
                "url": folder_url(filters, child_path),
                "count": 0,
                "cover": row,
            },
        )
        entry["count"] = int(entry["count"]) + 1

    breadcrumbs = [{"label": "全部文件", "url": folder_url(filters, "")}]
    parts = current.split("/") if current else []
    for index, part in enumerate(parts):
        path = "/".join(parts[: index + 1])
        breadcrumbs.append({"label": part, "url": folder_url(filters, path)})
    return {
        "current": current,
        "breadcrumbs": breadcrumbs,
        "folders": sorted(child_dirs.values(), key=lambda item: str(item["name"]).lower()),
        "files": files,
    }


def folder_url(filters: dict[str, str], folder: str) -> str:
    values = {
        key: value
        for key, value in filters.items()
        if value and value != "all" and key not in {"folder", "calendar_zoom", "calendar_year", "calendar_month"}
    }
    values["view"] = "folders"
    if folder:
        values["folder"] = folder
    return "/?" + urlencode(values)


def build_calendar_model(rows, filters: dict[str, str]) -> dict[str, object]:
    zoom = filters.get("calendar_zoom", "day")
    selected_year = filters.get("calendar_year", "")
    selected_month = filters.get("calendar_month", "")
    if zoom == "year":
        years: dict[str, list] = defaultdict(list)
        for row in rows:
            years[archive_datetime(row["mtime"]).strftime("%Y")].append(row)
        return {
            "zoom": zoom,
            "zoom_urls": calendar_zoom_urls(filters),
            "selected_year": selected_year,
            "selected_month": selected_month,
            "groups": [
                {
                    "label": f"{year}年",
                    "count": len(videos),
                    "cover": videos[0],
                    "url": calendar_url(filters, "month", year=year),
                }
                for year, videos in years.items()
            ],
        }

    if zoom == "month":
        months: dict[str, list] = defaultdict(list)
        for row in rows:
            date = archive_datetime(row["mtime"])
            months[date.strftime("%m")].append(row)
        return {
            "zoom": zoom,
            "zoom_urls": calendar_zoom_urls(filters),
            "selected_year": selected_year,
            "selected_month": selected_month,
            "groups": [
                {
                    "label": f"{int(month)}月",
                    "count": len(videos),
                    "cover": videos[0],
                    "url": calendar_url(filters, "day", year=selected_year, month=month),
                }
                for month, videos in months.items()
            ],
        }

    months: dict[str, dict[str, list]] = defaultdict(lambda: defaultdict(list))
    for row in rows:
        date = archive_datetime(row["mtime"])
        months[date.strftime("%Y年%m月")][date.strftime("%d日")].append(row)
    return {
        "zoom": zoom,
        "zoom_urls": calendar_zoom_urls(filters),
        "selected_year": selected_year,
        "selected_month": selected_month,
        "months": [
            {
                "label": month,
                "days": [{"label": day, "videos": videos} for day, videos in days.items()],
            }
            for month, days in months.items()
        ],
    }


def calendar_url(filters: dict[str, str], zoom: str, year: str | None = None, month: str | None = None) -> str:
    values = {
        key: value
        for key, value in filters.items()
        if value and value != "all" and key not in {"folder", "calendar_zoom", "calendar_year", "calendar_month"}
    }
    values["view"] = "calendar"
    values["calendar_zoom"] = zoom
    if year:
        values["calendar_year"] = year
    elif zoom in {"month", "day"} and filters.get("calendar_year"):
        values["calendar_year"] = filters["calendar_year"]
    if month:
        values["calendar_month"] = str(int(month))
    elif zoom == "day" and filters.get("calendar_month"):
        values["calendar_month"] = filters["calendar_month"]
    return "/?" + urlencode(values)


def calendar_zoom_urls(filters: dict[str, str]) -> dict[str, str]:
    urls = {"year": calendar_url(filters, "year")}
    urls["month"] = calendar_url(filters, "month") if filters.get("calendar_year") else "#"
    urls["day"] = calendar_url(filters, "day") if filters.get("calendar_year") and filters.get("calendar_month") else "#"
    return urls


app = create_app()
