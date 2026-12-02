"""Shared types and helpers for mining dashboard providers."""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from typing import Any, Optional
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def _dig(data: Any, path: str, default: Any = None) -> Any:
    """Read nested dict/list values using dot paths (supports worker keys)."""
    if not path:
        return default
    cur = data
    for part in path.split("."):
        if isinstance(cur, dict):
            cur = cur.get(part)
        elif isinstance(cur, list):
            try:
                cur = cur[int(part)]
            except (ValueError, IndexError, TypeError):
                return default
        else:
            return default
        if cur is None:
            return default
    return cur


def http_get_json(url: str, headers: Optional[dict[str, str]] = None, timeout: int = 12) -> dict[str, Any]:
    req = Request(url, headers=headers or {}, method="GET")
    with urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
    data = json.loads(raw)
    if not isinstance(data, dict):
        return {"data": data}
    return data


def http_post_json(
    url: str,
    payload: dict[str, Any],
    headers: Optional[dict[str, str]] = None,
    timeout: int = 12,
) -> dict[str, Any]:
    body = json.dumps(payload).encode("utf-8")
    hdrs = {"Content-Type": "application/json", **(headers or {})}
    req = Request(url, data=body, headers=hdrs, method="POST")
    with urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
    data = json.loads(raw)
    if not isinstance(data, dict):
        return {"data": data}
    return data


@dataclass
class MiningSnapshot:
    provider: str
    label: str
    configured: bool = False
    connected: bool = False
    balance: Optional[float] = None
    balance_unit: str = ""
    mining_status: str = "unknown"
    hashrate: Optional[float] = None
    hashrate_unit: str = "H/s"
    worker_count: int = 0
    workers: list[dict[str, Any]] = field(default_factory=list)
    rewards_total: Optional[float] = None
    rewards_pending: Optional[float] = None
    reward_unit: str = ""
    last_updated: str = ""
    message: str = ""
    error: Optional[str] = None
    source: str = ""
    meta: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def unconfigured(provider: str, label: str, message: str) -> MiningSnapshot:
    return MiningSnapshot(
        provider=provider,
        label=label,
        configured=False,
        connected=False,
        mining_status="not_configured",
        message=message,
        last_updated=_now_iso(),
    )


def fetch_error(provider: str, label: str, error: str, *, configured: bool = True) -> MiningSnapshot:
    return MiningSnapshot(
        provider=provider,
        label=label,
        configured=configured,
        connected=False,
        mining_status="error",
        error=error,
        message="Could not reach mining provider",
        last_updated=_now_iso(),
    )


def safe_fetch(fetch_fn):
    """Decorator-style wrapper for provider fetch methods."""
    def wrapper(self) -> MiningSnapshot:
        try:
            return fetch_fn(self)
        except HTTPError as exc:
            return fetch_error(self.provider, self.label, f"HTTP {exc.code}: {exc.reason}", configured=True)
        except URLError as exc:
            return fetch_error(self.provider, self.label, str(getattr(exc, "reason", exc)), configured=True)
        except json.JSONDecodeError:
            return fetch_error(self.provider, self.label, "Invalid JSON response", configured=True)
        except Exception as exc:  # noqa: BLE001 — surface provider errors to dashboard
            return fetch_error(self.provider, self.label, str(exc), configured=True)
    return wrapper
