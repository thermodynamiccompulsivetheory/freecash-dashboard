"""Mining pool dashboard API."""

from __future__ import annotations

from flask import Blueprint, jsonify

from services.mining import AbelNakamotoService, MaxPoolService

mining_bp = Blueprint("mining", __name__, url_prefix="/api/mining")


def _require_user():
    from app import _get_current_user
    return _get_current_user()


@mining_bp.get("/status")
def mining_status():
    """Combined MaxPool + Abel Nakamoto dashboard snapshots."""
    user = _require_user()
    if not user:
        return jsonify({"error": "unauthorized"}), 401

    maxpool = MaxPoolService().fetch()
    abel = AbelNakamotoService().fetch()
    return jsonify({
        "maxpool": maxpool.to_dict(),
        "abel_nakamoto": abel.to_dict(),
        "generated_at": maxpool.last_updated or abel.last_updated,
    })


@mining_bp.get("/maxpool")
def mining_maxpool():
    user = _require_user()
    if not user:
        return jsonify({"error": "unauthorized"}), 401
    return jsonify(MaxPoolService().fetch().to_dict())


@mining_bp.get("/abel-nakamoto")
def mining_abel_nakamoto():
    user = _require_user()
    if not user:
        return jsonify({"error": "unauthorized"}), 401
    return jsonify(AbelNakamotoService().fetch().to_dict())
