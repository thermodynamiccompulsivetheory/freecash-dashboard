"""MaxPool dashboard integration — configurable HTTP adapter."""

from __future__ import annotations

import os
from typing import Any

from .base import (
    MiningSnapshot,
    _dig,
    _now_iso,
    http_get_json,
    safe_fetch,
    unconfigured,
)


class MaxPoolService:
    """Fetch MaxPool (or compatible) miner stats from a user-configured API URL."""

    provider = "maxpool"
    label = "MaxPool"

    def __init__(self) -> None:
        self.api_url = (os.environ.get("MAXPOOL_API_URL") or "").strip().rstrip("/")
        self.api_key = (os.environ.get("MAXPOOL_API_KEY") or "").strip()
        self.wallet = (os.environ.get("MAXPOOL_WALLET") or "").strip()
        self.worker = (os.environ.get("MAXPOOL_WORKER") or "").strip()
        self.pool_id = (os.environ.get("MAXPOOL_POOL_ID") or "default").strip()
        self.adapter = (os.environ.get("MAXPOOL_ADAPTER") or "auto").strip().lower()
        self.balance_unit = (os.environ.get("MAXPOOL_BALANCE_UNIT") or "COIN").strip()
        self.reward_unit = self.balance_unit

    def _headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json", "User-Agent": "FreecashDashboard/3.0"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
            headers["X-API-Key"] = self.api_key
        return headers

    def _build_url(self) -> str | None:
        if not self.api_url:
            return None
        if "{wallet}" in self.api_url:
            if not self.wallet:
                return None
            url = self.api_url.replace("{wallet}", self.wallet)
            if self.worker:
                url = url.replace("{worker}", self.worker)
            return url
        if self.adapter == "miningcore" and self.wallet:
            return f"{self.api_url}/api/pools/{self.pool_id}/miners/{self.wallet}"
        return self.api_url

    @safe_fetch
    def fetch(self) -> MiningSnapshot:
        url = self._build_url()
        if not url:
            return unconfigured(
                self.provider,
                self.label,
                "Set MAXPOOL_API_URL (and MAXPOOL_WALLET if the URL contains {wallet}) in .env",
            )

        data = http_get_json(url, headers=self._headers())
        adapter = self.adapter
        if adapter == "auto":
            if "result" in data and isinstance(data.get("result"), dict):
                adapter = "miningcore"
            elif "workers" in data or "hashrate" in data:
                adapter = "generic"
            else:
                adapter = "generic"

        if adapter == "miningcore":
            return self._parse_miningcore(data, url)
        return self._parse_generic(data, url)

    def _parse_miningcore(self, data: dict[str, Any], source: str) -> MiningSnapshot:
        result = data.get("result") or {}
        perf = result.get("performance") or {}
        workers_raw = (perf.get("workers") or {}) if isinstance(perf, dict) else {}
        workers: list[dict[str, Any]] = []
        total_hashrate = 0.0
        for name, stats in workers_raw.items():
            if not isinstance(stats, dict):
                continue
            hr = float(stats.get("hashrate") or 0)
            total_hashrate += hr
            workers.append({
                "name": name or "default",
                "hashrate": hr,
                "hashrate_unit": "H/s",
                "status": "active" if hr > 0 else "idle",
            })

        pending = result.get("pendingBalance")
        paid = result.get("totalPaid")
        active = total_hashrate > 0 or bool(workers)

        return MiningSnapshot(
            provider=self.provider,
            label=self.label,
            configured=True,
            connected=True,
            balance=_f(pending),
            balance_unit=self.balance_unit,
            mining_status="active" if active else "idle",
            hashrate=total_hashrate or None,
            hashrate_unit="H/s",
            worker_count=len(workers),
            workers=workers,
            rewards_total=_f(paid),
            rewards_pending=_f(pending),
            reward_unit=self.reward_unit,
            last_updated=_now_iso(),
            message="Live data from Miningcore-compatible API",
            source=source,
            meta={"adapter": "miningcore"},
        )

    def _parse_generic(self, data: dict[str, Any], source: str) -> MiningSnapshot:
        balance = _f(_dig(data, os.environ.get("MAXPOOL_FIELD_BALANCE", "balance")))
        pending = _f(_dig(data, os.environ.get("MAXPOOL_FIELD_PENDING", "pending_balance")))
        paid = _f(_dig(data, os.environ.get("MAXPOOL_FIELD_PAID", "total_paid")))
        hashrate = _f(_dig(data, os.environ.get("MAXPOOL_FIELD_HASHRATE", "hashrate")))
        status_raw = str(_dig(data, os.environ.get("MAXPOOL_FIELD_STATUS", "status"), "") or "").lower()

        workers: list[dict[str, Any]] = []
        workers_node = _dig(data, os.environ.get("MAXPOOL_FIELD_WORKERS", "workers"), [])
        if isinstance(workers_node, dict):
            for name, w in workers_node.items():
                if isinstance(w, dict):
                    workers.append({
                        "name": name,
                        "hashrate": _f(w.get("hashrate")),
                        "hashrate_unit": w.get("hashrate_unit") or "H/s",
                        "status": w.get("status") or ("active" if _f(w.get("hashrate")) else "idle"),
                    })
        elif isinstance(workers_node, list):
            for w in workers_node:
                if isinstance(w, dict):
                    workers.append({
                        "name": w.get("name") or w.get("worker") or "worker",
                        "hashrate": _f(w.get("hashrate")),
                        "hashrate_unit": w.get("hashrate_unit") or "H/s",
                        "status": w.get("status") or "unknown",
                    })

        if hashrate is None and workers:
            hashrate = sum(w.get("hashrate") or 0 for w in workers) or None

        mining_status = status_raw or ("active" if (hashrate or 0) > 0 else "idle")

        return MiningSnapshot(
            provider=self.provider,
            label=self.label,
            configured=True,
            connected=True,
            balance=balance if balance is not None else pending,
            balance_unit=self.balance_unit,
            mining_status=mining_status,
            hashrate=hashrate,
            hashrate_unit=str(_dig(data, "hashrate_unit", "H/s") or "H/s"),
            worker_count=len(workers),
            workers=workers,
            rewards_total=paid,
            rewards_pending=pending,
            reward_unit=self.reward_unit,
            last_updated=str(_dig(data, "updated_at", _dig(data, "last_updated", _now_iso()))),
            message="Live data from configured MaxPool API",
            source=source,
            meta={"adapter": "generic"},
        )


def _f(value: Any) -> float | None:
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None
