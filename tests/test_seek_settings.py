import json
from importlib import import_module

import pytest
from fastapi.testclient import TestClient

from app.config import Settings, load_settings, normalize_seek_seconds, save_settings


def test_legacy_settings_gain_independent_seek_defaults(tmp_path):
    (tmp_path / "settings.json").write_text(
        '{"site_title":"归档","default_volume_percent":35,"thumbnail_resolution":720}', encoding="utf-8"
    )
    settings = load_settings(tmp_path)
    assert (settings.backward_seek_seconds, settings.forward_seek_seconds) == (10, 10)
    assert (settings.site_title, settings.default_volume_percent, settings.thumbnail_resolution) == ("归档", 35, 720)
    settings.backward_seek_seconds, settings.forward_seek_seconds = 7, 23
    save_settings(tmp_path, settings)
    saved = load_settings(tmp_path)
    assert (saved.backward_seek_seconds, saved.forward_seek_seconds) == (7, 23)


@pytest.mark.parametrize(("value", "expected"), [(0, 1), (-10, 1), (999, 120), ("invalid", 10), (None, 10), (float("inf"), 10)])
def test_seek_intervals_normalize_invalid_values(value, expected):
    assert normalize_seek_seconds(value) == expected


def test_seek_settings_post_persists_and_renders_both_directions(monkeypatch, tmp_path):
    monkeypatch.setenv("APP_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.setenv("APP_DATA_DIR", str(tmp_path / "data"))
    app = import_module("app.main").create_app()
    client = TestClient(app)
    response = client.post("/settings", data={
        "site_title": "视频归档", "video_root": "/media", "scan_interval_hours": "150",
        "default_volume_percent": "20", "video_extensions": ".mp4",
        "backward_seek_seconds": "7", "forward_seek_seconds": "23", "thumbnail_resolution": "720",
    }, follow_redirects=False)
    assert response.status_code == 303
    settings = load_settings(app.state.config_dir)
    assert (settings.backward_seek_seconds, settings.forward_seek_seconds) == (7, 23)
    assert (settings.thumbnail_resolution, settings.scan_interval_hours) == (720, 150)
    raw = json.loads((app.state.config_dir / "settings.json").read_text())
    assert (raw["backward_seek_seconds"], raw["forward_seek_seconds"]) == (7, 23)
    with app.state.db.connect() as conn:
        rows = dict(conn.execute("SELECT key, value FROM app_settings WHERE key IN ('backward_seek_seconds', 'forward_seek_seconds')").fetchall())
    assert rows == {"backward_seek_seconds": "7", "forward_seek_seconds": "23"}
    page = client.get("/settings")
    assert page.status_code == 200
    assert 'name="backward_seek_seconds"' in page.text and 'name="forward_seek_seconds"' in page.text
    assert "Shift + ← 使用 1/3，Ctrl + ← 使用 2.5 倍" in page.text
    assert "Shift + → 使用 1/3，Ctrl + → 使用 2.5 倍" in page.text
    assert "独立错开 ±8%" in page.text


def test_seek_bounds_are_saved_after_normalization(tmp_path):
    save_settings(tmp_path, Settings(backward_seek_seconds=0, forward_seek_seconds=999))
    settings = load_settings(tmp_path)
    assert (settings.backward_seek_seconds, settings.forward_seek_seconds) == (1, 120)
