"""Automation monitoring API (Phase 4)."""

from __future__ import annotations

from flask import Blueprint, jsonify, request

from services.automation_engine import (
    get_status,
    read_automation_logs,
    supervisor_tick,
)

automation_bp = Blueprint("automation", __name__, url_prefix="/api/automation")


def _require_user():
    from app import _get_current_user
    return _get_current_user()


@automation_bp.get("/status")
def automation_status():
    user = _require_user()
    if not user:
        return jsonify({"error": "unauthorized"}), 401
    status = get_status()
    tick = supervisor_tick()
    status["last_tick"] = tick
    return jsonify(status)


@automation_bp.post("/supervisor/tick")
def automation_supervisor_tick():
    user = _require_user()
    if not user:
        return jsonify({"error": "unauthorized"}), 401
    # Manual tick for admins debugging
    if user.get("role") not in ("admin", "service"):
        return jsonify({"error": "forbidden"}), 403
    return jsonify(supervisor_tick())


@automation_bp.get("/logs")
def automation_logs():
    user = _require_user()
    if not user:
        return jsonify({"error": "unauthorized"}), 401
    limit = int(request.args.get("limit", 80))
    return jsonify({"logs": read_automation_logs(limit), "count": limit})