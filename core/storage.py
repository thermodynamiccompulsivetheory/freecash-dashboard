"""JSON storage layer — retained for backward compatibility during DB migration."""

from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any

from core.config import settings

_lock = threading.RLock()


def _path(name: str) -> Path:
    return settings.store_dir / f"{name}.json"


def load_json(name: str) -> dict[str, Any]:
    path = _path(name)
    if not path.exists():
        return {}
    with _lock:
        try:
            with open(path, encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return {}


def save_json(name: str, data: dict[str, Any]) -> None:
    path = _path(name)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    with _lock:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
        tmp.replace(path)


def load_users() -> dict[str, Any]:
    data = load_json("users")
    return data.get("users", {})


def user_dir(username: str) -> Path:
    return settings.store_dir / "users" / username


def user_load(username: str, name: str) -> dict[str, Any]:
    path = user_dir(username) / f"{name}.json"
    if not path.exists():
        return {}
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def user_save(username: str, name: str, data: dict[str, Any]) -> None:
    path = user_dir(username) / f"{name}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
    tmp.replace(path)
