"""Security middleware — headers, CSRF, sanitization, subprocess safety."""

from __future__ import annotations

import re
import secrets
import shlex
import subprocess
from typing import Sequence

from flask import Flask, g, jsonify, request, session

DEVICE_SERIAL_RE = re.compile(r"^[A-Za-z0-9_.:\-]+$")
LTC_ADDRESS_RE = re.compile(r"^(ltc1|[LM3])[a-zA-HJ-NP-Z0-9]{25,90}$")


def install_security(app: Flask) -> None:
    """Register before/after request hooks for enterprise security posture."""

    @app.before_request
    def _csrf_and_user():
        from core.auth import get_current_user
        from core.storage import load_users

        g.current_user = get_current_user(load_users)
        g.csrf_token = session.get("csrf_token")
        if not g.csrf_token:
            g.csrf_token = secrets.token_hex(32)
            session["csrf_token"] = g.csrf_token

        if not app.config.get("CSRF_ENABLED", True):
            return None

        if request.method in ("POST", "PUT", "PATCH", "DELETE"):
            # Skip CSRF for API-key authenticated CLI tools
            if request.headers.get("X-API-Key"):
                return None
            # Skip for login/register (no session yet) — rate-limited separately
            if request.path in ("/api/login", "/api/register"):
                return None
            token = (
                request.headers.get("X-CSRF-Token")
                or (request.get_json(silent=True) or {}).get("csrf_token")
                or request.form.get("csrf_token")
            )
            if not token or not secrets.compare_digest(token, session.get("csrf_token", "")):
                if request.path.startswith("/api/"):
                    return jsonify({"error": "csrf_failed", "message": "Invalid CSRF token"}), 403
        return None

    @app.after_request
    def _security_headers(response):
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
        response.headers["Cross-Origin-Opener-Policy"] = "same-origin"
        # CSP — allow self + jsDelivr for QR lib (SRI preferred in templates)
        csp = (
            "default-src 'self'; "
            "script-src 'self' https://cdn.jsdelivr.net 'unsafe-inline'; "
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
            "font-src 'self' https://fonts.gstatic.com data:; "
            "img-src 'self' data: blob:; "
            "connect-src 'self'; "
            "frame-ancestors 'none'; "
            "base-uri 'self'; "
            "form-action 'self'"
        )
        response.headers["Content-Security-Policy"] = csp
        if app.config.get("SESSION_COOKIE_SECURE"):
            response.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
        # Expose CSRF token for SPA
        if g.get("csrf_token"):
            response.headers["X-CSRF-Token"] = g.csrf_token
        return response


def validate_device_serial(serial: str) -> bool:
    if not serial or len(serial) > 128:
        return False
    if ".." in serial or "/" in serial or "\\" in serial:
        return False
    return bool(DEVICE_SERIAL_RE.match(serial))


def validate_ltc_address(address: str) -> bool:
    if not address or len(address) > 128:
        return False
    return bool(LTC_ADDRESS_RE.match(address))


def run_safe(
    args: Sequence[str],
    *,
    timeout: int = 30,
    input_text: str | None = None,
    env: dict | None = None,
) -> subprocess.CompletedProcess:
    """Run a subprocess with shell=False only. Never interpolate user input into a shell string."""
    return subprocess.run(
        list(args),
        shell=False,
        text=True,
        timeout=timeout,
        capture_output=True,
        input=input_text,
        env=env,
        check=False,
    )


def quote_arg(value: str) -> str:
    """Shell-escape when a shell is unavoidable (prefer run_safe instead)."""
    return shlex.quote(value)
