"""Automation supervisor: process polling, retries, structured event records."""

from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent.parent
STORE_DIR = BASE_DIR / "store"
AGENT_REPORTS = STORE_DIR / "agent_reports.jsonl"


def _env_bool(name: str, default: bool = True) -> bool:
    val = os.environ.get(name)
    if val is None:
        return default
    return val.strip().lower() in ("1", "true", "yes", "on")


def _max_retries() -> int:
    try:
        return max(0, int(os.environ.get("AGENT_MAX_RETRIES", "3")))
    except ValueError:
        return 3


def _retry_delay_sec() -> int:
    try:
        return max(5, int(os.environ.get("AGENT_RETRY_DELAY_SEC", "30")))
    except ValueError:
        return 30


def record_agent_event(agent_id: str, event: str, detail: dict[str, Any] | None = None) -> None:
    """Append to agent_reports.jsonl and automation log."""
    try:
        from core.logging import log_automation

        payload = {
            "agent": agent_id,
            "event": event,
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "data": detail or {},
        }
        STORE_DIR.mkdir(parents=True, exist_ok=True)
        with AGENT_REPORTS.open("a", encoding="utf-8") as f:
            f.write(json.dumps(payload) + "\n")
        log_automation(event, agent_id=agent_id, **(detail or {}))
    except Exception:
        pass


def supervisor_tick() -> dict[str, Any]:
    """Poll running agent processes, fire retries, return status snapshot."""
    try:
        import agent_launcher as launcher
    except ImportError:
        return {"ok": False, "error": "agent_launcher unavailable"}

    now = time.time()
    retries_fired = []

    # Process scheduled retries
    pending = getattr(launcher, "_pending_retry", {})
    for agent_id, retry_at in list(pending.items()):
        if now >= retry_at:
            del pending[agent_id]
            launcher._retry_meta.setdefault(agent_id, {"attempts": 0})
            result = launcher.start(agent_id)
            retries_fired.append({"agent_id": agent_id, "launch": result})
            record_agent_event(agent_id, "auto_retry_started", result)

    polls = launcher.poll_all() if hasattr(launcher, "poll_all") else []

    return {
        "ok": True,
        "polled": len(polls),
        "retries_fired": retries_fired,
        "pending_retries": {
            k: max(0, int(v - now)) for k, v in pending.items()
        },
        "running": launcher.list_running(),
        "auto_retry_enabled": _env_bool("AGENT_AUTO_RETRY", True),
        "max_retries": _max_retries(),
    }


def get_status() -> dict[str, Any]:
    try:
        import agent_launcher as launcher
    except ImportError:
        return {"supervisor": False, "running": []}

    pending = getattr(launcher, "_pending_retry", {})
    retry_meta = getattr(launcher, "_retry_meta", {})
    return {
        "supervisor": _env_bool("AGENT_SUPERVISOR_ENABLED", True),
        "auto_retry": _env_bool("AGENT_AUTO_RETRY", True),
        "max_retries": _max_retries(),
        "retry_delay_sec": _retry_delay_sec(),
        "pending_retries": pending,
        "retry_meta": retry_meta,
        "running": launcher.list_running(),
    }


def read_automation_logs(limit: int = 100) -> list[dict[str, Any]]:
    path = BASE_DIR / "logs" / "automation.jsonl"
    if not path.exists():
        return []
    limit = max(1, min(limit, 500))
    lines = path.read_text(encoding="utf-8", errors="replace").strip().splitlines()
    rows = []
    for line in lines[-limit:]:
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return list(reversed(rows))