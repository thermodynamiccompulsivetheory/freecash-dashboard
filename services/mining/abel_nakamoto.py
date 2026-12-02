"""Abel Nakamoto / Abelian mining dashboard integration."""

from __future__ import annotations

import os
from typing import Any

from .base import (
    MiningSnapshot,
    _dig,
    _now_iso,
    http_get_json,
    http_post_json,
    safe_fetch,
    unconfigured,
)


class AbelNakamotoService:
    """
    Fetch Abel Nakamoto pool stats from:
    1. ABEL_NAKAMOTO_API_URL — user-provided pool dashboard HTTP endpoint
    2. ABEL_RPC_URL — abec JSON-RPC (gethashespersec, getgenerate)
    """

    provider = "abel_nakamoto"
    label = "Abel Nakamoto"

    def __init__(self) -> None:
        self.api_url = (os.environ.get("ABEL_NAKAMOTO_API_URL") or "").strip().rstrip("/")
        self.api_key = (os.environ.get("ABEL_NAKAMOTO_API_KEY") or "").strip()
        self.wallet = (os.environ.get("ABEL_NAKAMOTO_WALLET") or "").strip()
        self.worker = (os.environ.get("ABEL_NAKAMOTO_WORKER") or "").strip()
        self.rpc_url = (os.environ.get("ABEL_RPC_URL") or "").strip()
        self.rpc_user = (os.environ.get("ABEL_RPC_USER") or "").strip()
        self.rpc_password = (os.environ.get("ABEL_RPC_PASSWORD") or "").strip()
        self.balance_unit = (os.environ.get("ABEL_BALANCE_UNIT") or "ABEL").strip()

    def _headers(self) -> dict[str, str]:
        headers = {"Accept": "application/json", "User-Agent": "FreecashDashboard/3.0"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
            headers["X-API-Key"] = self.api_key
        return headers

    def _build_http_url(self) -> str | None:
        if not self.api_url:
            return None
        url = self.api_url
        if "{wallet}" in url:
            if not self.wallet:
                return None
            url = url.replace("{wallet}", self.wallet)
        if "{worker}" in url and self.worker:
            url = url.replace("{worker}", self.worker)
        return url

    @safe_fetch
    def fetch(self) -> MiningSnapshot:
        http_url = self._build_http_url()
        if http_url:
            data = http_get_json(http_url, headers=self._headers())
            return self._parse_http(data, http_url)

        if self.rpc_url:
            return self._fetch_rpc()

        return unconfigured(
            self.provider,
            self.label,
            "Set ABEL_NAKAMOTO_API_URL or ABEL_RPC_URL in .env to connect the pool dashboard",
        )

    def _rpc_call(self, method: str, params: list[Any] | None = None) -> Any:
        auth_header = {}
        if self.rpc_user:
            import base64

            token = base64.b64encode(f"{self.rpc_user}:{self.rpc_password}".encode()).decode()
            auth_header["Authorization"] = f"Basic {token}"

        payload = {"jsonrpc": "1.0", "id": "fc-dashboard", "method": method, "params": params or []}
        result = http_post_json(self.rpc_url, payload, headers={**self._headers(), **auth_header})
        if result.get("error"):
            raise RuntimeError(result["error"].get("message") if isinstance(result["error"], dict) else str(result["error"]))
        return result.get("result")

    def _fetch_rpc(self) -> MiningSnapshot:
        generating = self._rpc_call("getgenerate")
        hashrate = self._rpc_call("gethashespersec")
        try:
            network_hps = self._rpc_call("getnetworkhashps")
        except Exception:
            network_hps = None

        hr = _f(hashrate) or 0.0
        mining_status = "active" if generating and hr > 0 else ("idle" if generating else "offline")

        workers = [{
            "name": self.worker or "local-node",
            "hashrate": hr or None,
            "hashrate_unit": "H/s",
            "status": "active" if hr > 0 else "idle",
        }]

        return MiningSnapshot(
            provider=self.provider,
            label=self.label,
            configured=True,
            connected=True,
            balance=None,
            balance_unit=self.balance_unit,
            mining_status=mining_status,
            hashrate=hr or None,
            hashrate_unit="H/s",
            worker_count=1,
            workers=workers,
            rewards_total=None,
            rewards_pending=None,
            reward_unit=self.balance_unit,
            last_updated=_now_iso(),
            message="Node RPC — pool balance requires ABEL_NAKAMOTO_API_URL",
            source=self.rpc_url,
            meta={"adapter": "abec_rpc", "network_hashrate": network_hps, "generating": bool(generating)},
        )

    def _parse_http(self, data: dict[str, Any], source: str) -> MiningSnapshot:
        balance = _f(_dig(data, os.environ.get("ABEL_FIELD_BALANCE", "balance")))
        pending = _f(_dig(data, os.environ.get("ABEL_FIELD_PENDING", "pending_balance")))
        paid = _f(_dig(data, os.environ.get("ABEL_FIELD_PAID", "total_paid")))
        hashrate = _f(_dig(data, os.environ.get("ABEL_FIELD_HASHRATE", "hashrate")))
        status_raw = str(_dig(data, os.environ.get("ABEL_FIELD_STATUS", "status"), "") or "").lower()

        workers: list[dict[str, Any]] = []
        workers_node = _dig(data, os.environ.get("ABEL_FIELD_WORKERS", "workers"), [])
        if isinstance(workers_node, dict):
            for name, w in workers_node.items():
                if isinstance(w, dict):
                    workers.append({
                        "name": name,
                        "hashrate": _f(w.get("hashrate")),
                        "hashrate_unit": w.get("hashrate_unit") or "H/s",
                        "status": w.get("status") or "unknown",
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
            reward_unit=self.balance_unit,
            last_updated=str(_dig(data, "updated_at", _dig(data, "last_updated", _now_iso()))),
            message="Live data from configured Abel Nakamoto API",
            source=source,
            meta={"adapter": "http"},
        )


def _f(value: Any) -> float | None:
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None
