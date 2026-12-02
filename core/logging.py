"""Centralized logging for dashboard and automation."""

from __future__ import annotations

import json
import logging
import os
from datetime import datetime, timezone
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent.parent
LOG_DIR = BASE_DIR / "logs"
AUTOMATION_JSONL = LOG_DIR / "automation.jsonl"

_configured = False


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def configure_logging() -> None:
    global _configured
    if _configured:
        return
    _configured = True

    LOG_DIR.mkdir(parents=True, exist_ok=True)
    level_name = os.environ.get("LOG_LEVEL", "INFO").upper()
    level = getattr(logging, level_name, logging.INFO)

    root = logging.getLogger("freecash")
    root.setLevel(level)
    if not root.handlers:
        fmt = logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s")
        console = logging.StreamHandler()
        console.setFormatter(fmt)
        root.addHandler(console)

        app_log = LOG_DIR / "app.log"
        file_handler = RotatingFileHandler(
            app_log, maxBytes=2_000_000, backupCount=5, encoding="utf-8"
        )
        file_handler.setFormatter(fmt)
        root.addHandler(file_handler)

    for name in ("automation", "wallet", "vm", "auth"):
        logging.getLogger(f"freecash.{name}").setLevel(level)


def _append_jsonl(path: Path, payload: dict[str, Any]) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(payload, default=str) + "\n")
    except OSError:
        pass


def log_event(channel: str, level: str, message: str, **extra: Any) -> None:
    configure_logging()
    logger = logging.getLogger(f"freecash.{channel}")
    record = {"ts": _now_iso(), "channel": channel, "level": level, "message": message, **extra}
    line = json.dumps(record, default=str)
    if level == "ERROR":
        logger.error(line)
    elif level == "WARN":
        logger.warning(line)
    else:
        logger.info(line)
    if channel == "automation":
        _append_jsonl(AUTOMATION_JSONL, record)


def log_automation(action: str, **fields: Any) -> None:
    log_event("automation", "INFO", action, action=action, **fields)