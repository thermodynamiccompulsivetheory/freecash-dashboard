"""Authentication helpers — password hashing, sessions, API keys, lockout."""

from __future__ import annotations

import base64
import hashlib
import os
import time
from functools import wraps
from typing import Any, Callable

from flask import g, jsonify, redirect, request, session, url_for

from core.config import settings

# In-memory lockout tracker (process-local; fine for single-node / Docker)
_login_attempts: dict[str, list[float]] = {}
_lockouts: dict[str, float] = {}


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, 600_000)
    return (
        f"pbkdf2:sha256:600000$"
        f"{base64.b64encode(salt).decode()}$"
        f"{base64.b64encode(dk).decode()}"
    )


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        parts = stored_hash.split("$")
        iterations_str = parts[0].split(":")[2]
        salt = base64.b64decode(parts[1])
        expected = base64.b64decode(parts[2])
        dk = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, int(iterations_str))
        return dk == expected
    except Exception:
        return False


def validate_password_strength(password: str) -> tuple[bool, str]:
    min_len = settings.min_password_length
    if len(password) < min_len:
        return False, f"Password must be at least {min_len} characters"
    if password.lower() in {"password", "freecash", "admin", "12345678", "freecash123"}:
        return False, "Password is too common"
    has_letter = any(c.isalpha() for c in password)
    has_digit = any(c.isdigit() for c in password)
    if not (has_letter and has_digit):
        return False, "Password must include letters and numbers"
    return True, ""


def client_ip() -> str:
    forwarded = request.headers.get("X-Forwarded-For", "")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.remote_addr or "unknown"


def is_locked_out(username: str) -> bool:
    key = f"{username}:{client_ip()}"
    until = _lockouts.get(key, 0)
    return time.time() < until


def record_failed_login(username: str) -> None:
    key = f"{username}:{client_ip()}"
    now = time.time()
    window = 60 * settings.login_lockout_minutes
    attempts = [t for t in _login_attempts.get(key, []) if now - t < window]
    attempts.append(now)
    _login_attempts[key] = attempts
    if len(attempts) >= settings.login_max_attempts:
        _lockouts[key] = now + window


def clear_failed_logins(username: str) -> None:
    key = f"{username}:{client_ip()}"
    _login_attempts.pop(key, None)
    _lockouts.pop(key, None)


def get_current_user(load_users: Callable[[], dict]) -> dict[str, Any] | None:
    """Resolve user from session or scoped API key. API key ≠ blanket admin."""
    if "user" in session:
        username = session["user"]
        users = load_users()
        user = users.get(username)
        if user:
            return user

    key = request.headers.get("X-API-Key", "")
    # Query-string API keys are rejected (leak via logs/Referer)
    if key and key == settings.api_key:
        # Scoped service identity — not full admin unless header requests admin scope
        # Default: service role with admin store access for CLI tools, but role is "service"
        scope = request.headers.get("X-API-Scope", "service")
        role = "admin" if scope == "admin" else "service"
        return {
            "username": "api",
            "display_name": "API Client",
            "role": role,
            "via_api_key": True,
        }
    return None


def login_required(f):
    @wraps(f)
    def wrapped(*args, **kwargs):
        user = getattr(g, "current_user", None)
        if not user:
            if (
                request.headers.get("Accept", "").startswith("application/json")
                or request.headers.get("X-Requested-With") == "XMLHttpRequest"
                or request.path.startswith("/api/")
            ):
                return jsonify({"error": "unauthorized", "message": "Login required"}), 401
            return redirect(url_for("pages.login_page"))
        return f(*args, **kwargs)

    return wrapped


def role_required(*roles: str):
    def decorator(f):
        @wraps(f)
        @login_required
        def wrapped(*args, **kwargs):
            user = getattr(g, "current_user", None) or {}
            if user.get("role") not in roles:
                return jsonify({"error": "forbidden", "message": "Insufficient permissions"}), 403
            return f(*args, **kwargs)

        return wrapped

    return decorator


def admin_required(f):
    return role_required("admin")(f)


def permission_required(permission: str):
    """RBAC permission check. Admin has all; service has write ops; viewer is read-only."""

    ROLE_PERMS = {
        "admin": {"*"},
        "service": {
            "agents:write",
            "agents:read",
            "accounts:read",
            "accounts:write",
            "wallets:write",
            "wallets:read",
            "report:write",
            "devices:read",
        },
        "user": {
            "agents:read",
            "agents:write",
            "accounts:read",
            "accounts:write",
            "wallets:read",
            "wallets:write",
            "devices:read",
            "crypto:read",
            "vmos:read",
            "gateway:read",
            "settings:self",
        },
        "viewer": {
            "agents:read",
            "accounts:read",
            "wallets:read",
            "devices:read",
            "crypto:read",
            "vmos:read",
            "gateway:read",
        },
    }

    def decorator(f):
        @wraps(f)
        @login_required
        def wrapped(*args, **kwargs):
            user = getattr(g, "current_user", None) or {}
            role = user.get("role", "viewer")
            perms = ROLE_PERMS.get(role, set())
            if "*" not in perms and permission not in perms:
                return jsonify({
                    "error": "forbidden",
                    "message": f"Permission required: {permission}",
                }), 403
            return f(*args, **kwargs)

        return wrapped

    return decorator
