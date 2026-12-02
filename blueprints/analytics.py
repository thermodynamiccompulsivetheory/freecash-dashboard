"""Analytics & reporting API blueprint."""

from __future__ import annotations

from datetime import datetime, timezone, timedelta

from flask import Blueprint, jsonify, request

analytics_bp = Blueprint("analytics", __name__, url_prefix="/api/analytics")


def _now():
    return datetime.now(timezone.utc)


def _require_user():
    from app import _get_current_user
    user = _get_current_user()
    if not user:
        return None
    return user


def _store_user(user: dict) -> str:
    return user["username"] if user.get("username") != "api" else "admin"


@analytics_bp.get("/overview")
def analytics_overview():
    """Aggregate KPIs from JSON stores (works during DB migration)."""
    user = _require_user()
    if not user:
        return jsonify({"error": "unauthorized"}), 401

    from app import _user_store

    username = _store_user(user)
    accounts = _user_store(username, "accounts").get("accounts", {})
    agents = _user_store(username, "agents").get("agents", {})
    wallets = _user_store(username, "wallets").get("wallets", {})

    total_earned = sum(float(w.get("total_earned") or 0) for w in wallets.values())
    total_spent = sum(abs(float(w.get("total_spent") or 0)) for w in wallets.values())
    pending = sum(float(w.get("pending_rewards") or 0) for w in wallets.values())

    by_status: dict[str, int] = {}
    for a in agents.values():
        st = a.get("status") or "unknown"
        by_status[st] = by_status.get(st, 0) + 1

    success = by_status.get("completed", 0)
    failed = by_status.get("failed", 0)
    total_done = success + failed
    success_rate = round((success / total_done) * 100, 1) if total_done else 0.0

    return jsonify({
        "kpis": {
            "accounts": len(accounts),
            "agents_total": len(agents),
            "agents_running": by_status.get("in_progress", 0),
            "total_earned_eur": round(total_earned, 2),
            "total_spent_eur": round(total_spent, 2),
            "net_profit_eur": round(total_earned - total_spent, 2),
            "pending_eur": round(pending, 2),
            "success_rate_pct": success_rate,
        },
        "agents_by_status": by_status,
        "generated_at": _now().isoformat(),
    })


@analytics_bp.get("/timeline")
def analytics_timeline():
    user = _require_user()
    if not user:
        return jsonify({"error": "unauthorized"}), 401

    from app import _user_store

    username = _store_user(user)
    wallets = _user_store(username, "wallets").get("wallets", {})
    days = int(request.args.get("days", 14))
    days = max(1, min(days, 90))

    buckets: dict[str, dict] = {}
    start = _now() - timedelta(days=days - 1)
    for i in range(days):
        d = (start + timedelta(days=i)).strftime("%Y-%m-%d")
        buckets[d] = {"date": d, "earned": 0.0, "spent": 0.0, "tx_count": 0}

    for w in wallets.values():
        for tx in w.get("transactions") or []:
            ts = tx.get("timestamp") or tx.get("created_at") or ""
            day = str(ts)[:10]
            if day not in buckets:
                continue
            amt = float(tx.get("amount") or 0)
            buckets[day]["tx_count"] += 1
            if amt >= 0:
                buckets[day]["earned"] += amt
            else:
                buckets[day]["spent"] += abs(amt)

    return jsonify({"days": days, "series": list(buckets.values())})


@analytics_bp.get("/agents/health")
def analytics_agent_health():
    user = _require_user()
    if not user:
        return jsonify({"error": "unauthorized"}), 401

    from app import _user_store

    username = _store_user(user)
    agents = _user_store(username, "agents").get("agents", {})
    rows = []
    for aid, a in agents.items():
        rows.append({
            "id": aid,
            "name": a.get("name") or aid,
            "status": a.get("status"),
            "progress": a.get("progress", 0),
            "skill": a.get("skill"),
            "last_error": (a.get("last_error") or "")[:200],
            "device_id": a.get("device_id") or "",
            "updated_at": a.get("updated_at") or a.get("last_update") or "",
        })
    return jsonify({"agents": rows, "count": len(rows)})
