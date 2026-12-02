#!/usr/bin/env python3
"""
Freecash Family Dashboard — Backend API Server
Multi-account management, agent progress tracking, smart wallet integration.
Now with username/password authentication + API key support for CLI tools.
"""

import base64
import hashlib
import json
import os
import secrets
import subprocess
import sys
import threading
import uuid
from datetime import datetime, timezone
from functools import wraps
from io import BytesIO
from pathlib import Path
from queue import Queue
from urllib.request import Request, urlopen
from urllib.error import URLError

# Load .env before any os.environ reads (python-dotenv handles CRLF on Windows)
try:
    from dotenv import load_dotenv
    load_dotenv(Path(__file__).resolve().parent / ".env")
except ImportError:
    pass

from flask import Flask, jsonify, request, render_template, Response, session, redirect, url_for

try:
    from core.logging import configure_logging
    configure_logging()
except Exception:
    pass

# ── Local imports ────────────────────────────────────────────────────────
try:
    from live_scanner import full_scan as system_scan
except ImportError:
    def system_scan(force=False): return {"error": "live_scanner not available"}

try:
    from agent_launcher import start as launcher_start, stop as launcher_stop, \
        poll as launcher_poll, list_running as launcher_list, stop_all as launcher_stop_all
except ImportError:
    def launcher_start(aid): return {"error": "launcher not available"}
    def launcher_stop(aid): return {"error": "launcher not available"}
    def launcher_poll(aid): return {"error": "launcher not available"}
    def launcher_list(): return []
    def launcher_stop_all(): return {"error": "launcher not available"}

try:
    from freecash_scraper import (
        quick_balance_instruction, get_sync_instructions,
        save_scrape_result, load_cached_data,
    )
except ImportError:
    def quick_balance_instruction(d): return {"error": "scraper not available"}
    def get_sync_instructions(d): return {"error": "scraper not available"}
    def save_scrape_result(d): return d
    def load_cached_data(): return None

try:
    from crypto_wallet import full_snapshot as crypto_snapshot, add_wallet as crypto_add, \
        load_wallets as crypto_load, remove_wallet as crypto_remove, ltc_eur_rate
except ImportError:
    def crypto_snapshot(): return {"error": "crypto_wallet not available"}
    def crypto_add(n, a, c="LTC", l=""): return {"error": "not available"}
    def crypto_load(): return {"wallets": {}}
    def crypto_remove(n): return False
    def ltc_eur_rate(): return 0

# ZETA Agent (MOSS-ZETA inspired Android game automation)
try:
    from zeta_agent import ZetaAgentManager, AgentStatus
except ImportError:
    ZetaAgentManager = None
    AgentStatus = None

# ── Config ──────────────────────────────────────────────────────────────
BASE_DIR = Path(__file__).resolve().parent
STORE_DIR = BASE_DIR / "store"
CONFIG_PATH = BASE_DIR / "config.json"

app = Flask(__name__)

# ── Persistent secret key (reuse across restarts) ───────────────────────
def _load_or_create_secret_key():
    """Load secret key from config, or generate and save one."""
    try:
        if CONFIG_PATH.exists():
            cfg = json.loads(CONFIG_PATH.read_text())
            key = cfg.get("secret_key", "")
            if key:
                return key
    except Exception:
        pass
    key = secrets.token_hex(32)
    try:
        cfg = json.loads(CONFIG_PATH.read_text()) if CONFIG_PATH.exists() else {}
    except Exception:
        cfg = {}
    cfg["secret_key"] = key
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    CONFIG_PATH.write_text(json.dumps(cfg, indent=2))
    return key

app.secret_key = _load_or_create_secret_key()
app.config["SESSION_COOKIE_NAME"] = "fc_session"
app.config["SESSION_COOKIE_SAMESITE"] = os.environ.get("SESSION_COOKIE_SAMESITE", "Lax")
app.config["SESSION_COOKIE_PATH"] = "/"
app.config["SESSION_COOKIE_HTTPONLY"] = True
app.config["SESSION_COOKIE_SECURE"] = os.environ.get("SESSION_COOKIE_SECURE", "false").lower() in ("1", "true", "yes")
app.config["SESSION_PERMANENT"] = True
_session_hours = int(os.environ.get("SESSION_LIFETIME_HOURS", "8"))
app.config["PERMANENT_SESSION_LIFETIME"] = 3600 * max(1, min(_session_hours, 168))
app.config["CSRF_ENABLED"] = os.environ.get("CSRF_ENABLED", "true").lower() not in ("0", "false", "no")
ALLOW_OPEN_REGISTRATION = os.environ.get("ALLOW_OPEN_REGISTRATION", "false").lower() in ("1", "true", "yes")
MIN_PASSWORD_LENGTH = int(os.environ.get("MIN_PASSWORD_LENGTH", "12"))
CRYPTO_SEND_REQUIRES_ADMIN = os.environ.get("CRYPTO_SEND_REQUIRES_ADMIN", "true").lower() not in ("0", "false", "no")

# Prefer env over config.json for API key
API_KEY = os.environ.get("FREECASH_API_KEY", "")
if not API_KEY:
    try:
        cfg = json.loads(CONFIG_PATH.read_text()) if CONFIG_PATH.exists() else {}
        API_KEY = cfg.get("api_key", "")
    except Exception:
        pass
if not API_KEY or str(API_KEY).startswith("SET_VIA_ENV"):
    # auto-generate and save (do not print at startup)
    API_KEY = "fc_" + secrets.token_hex(16)
    try:
        cfg = json.loads(CONFIG_PATH.read_text()) if CONFIG_PATH.exists() else {}
    except Exception:
        cfg = {}
    cfg["api_key"] = API_KEY
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    CONFIG_PATH.write_text(json.dumps(cfg, indent=2))

# ── Login lockout (in-process) ──────────────────────────────────────────
_login_attempts: dict = {}
_lockouts: dict = {}
LOGIN_MAX_ATTEMPTS = int(os.environ.get("LOGIN_MAX_ATTEMPTS", "5"))
LOGIN_LOCKOUT_MINUTES = int(os.environ.get("LOGIN_LOCKOUT_MINUTES", "15"))


def _client_ip() -> str:
    forwarded = request.headers.get("X-Forwarded-For", "")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.remote_addr or "unknown"


def _is_locked_out(username: str) -> bool:
    import time as _t
    key = f"{username}:{_client_ip()}"
    return _t.time() < _lockouts.get(key, 0)


def _record_failed_login(username: str) -> None:
    import time as _t
    key = f"{username}:{_client_ip()}"
    now = _t.time()
    window = 60 * LOGIN_LOCKOUT_MINUTES
    attempts = [t for t in _login_attempts.get(key, []) if now - t < window]
    attempts.append(now)
    _login_attempts[key] = attempts
    if len(attempts) >= LOGIN_MAX_ATTEMPTS:
        _lockouts[key] = now + window


def _clear_failed_logins(username: str) -> None:
    key = f"{username}:{_client_ip()}"
    _login_attempts.pop(key, None)
    _lockouts.pop(key, None)


def _public_config(cfg: dict) -> dict:
    """Strip secrets before returning config to clients."""
    return {
        "dashboard": {
            "title": (cfg.get("dashboard") or {}).get("title", "Freecash Control Center"),
            "refresh_interval_seconds": (cfg.get("dashboard") or {}).get("refresh_interval_seconds", 10),
            "theme": (cfg.get("dashboard") or {}).get("theme", "system"),
        },
        "freecash": {
            "default_currency": (cfg.get("freecash") or {}).get("default_currency", "EUR"),
            "offer_types": (cfg.get("freecash") or {}).get("offer_types", []),
            "supported_skills": (cfg.get("freecash") or {}).get("supported_skills", []),
        },
        "notifications": cfg.get("notifications") or {},
        "vmos": {
            "api_base": (cfg.get("vmos") or {}).get("api_base", ""),
            "screenshot_refresh_seconds": (cfg.get("vmos") or {}).get("screenshot_refresh_seconds", 5),
            "configured": bool((cfg.get("vmos") or {}).get("api_key") or (cfg.get("vmos") or {}).get("session_token") or os.environ.get("VMOS_API_KEY")),
        },
        "integrations": {
            "twocaptcha_configured": bool((cfg.get("2captcha") or {}).get("api_key") or os.environ.get("TWOCAPTCHA_API_KEY")),
            "grizzlysms_configured": bool((cfg.get("grizzlysms") or {}).get("api_key") or os.environ.get("GRIZZLYSMS_API_KEY")),
            "openrouter_configured": bool((cfg.get("openrouter") or {}).get("api_key") or os.environ.get("OPENROUTER_API_KEY")),
        },
    }


def _admin_config_hints(cfg: dict) -> dict:
    view = _public_config(cfg)
    api = cfg.get("api_key") or API_KEY or ""
    vmos = cfg.get("vmos") or {}
    view["secrets"] = {
        "api_key_set": bool(api),
        "api_key_hint": api[-4:] if api else "",
        "vmos_api_key_set": bool(vmos.get("api_key") or os.environ.get("VMOS_API_KEY")),
        "vmos_session_set": bool(vmos.get("session_token") or os.environ.get("VMOS_SESSION_TOKEN")),
        "vmos_username": vmos.get("username") or os.environ.get("VMOS_USERNAME", ""),
        "twocaptcha_set": bool((cfg.get("2captcha") or {}).get("api_key") or os.environ.get("TWOCAPTCHA_API_KEY")),
        "grizzlysms_set": bool((cfg.get("grizzlysms") or {}).get("api_key") or os.environ.get("GRIZZLYSMS_API_KEY")),
        "openrouter_set": bool((cfg.get("openrouter") or {}).get("api_key") or os.environ.get("OPENROUTER_API_KEY")),
    }
    return view


# ── SSE (Server-Sent Events) subscribers ────────────────────────────────
sse_subscribers: list[Queue] = []

def sse_publish(event: str, data: dict):
    payload = f"event: {event}\\ndata: {json.dumps(data)}\\n\\n"
    dead = []
    for q in sse_subscribers:
        try:
            q.put_nowait(payload)
        except Exception:
            dead.append(q)
    for q in dead:
        sse_subscribers.remove(q)

# ── Gateway notification routing ──────────────────────────────────
_GATEWAY_NOTIFY_ENABLED = True

def _gateway_notify(message: str, event_type: str = "agent_update"):
    """Write notification to ~/.hermes/notifications/.
    The Gateway Bridge cron job (every 1m) picks these up and delivers
    them through the Hermes gateway to connected platforms (Telegram etc.).
    """
    if not _GATEWAY_NOTIFY_ENABLED:
        return
    try:
        notify_dir = Path.home() / ".hermes" / "notifications"
        notify_dir.mkdir(parents=True, exist_ok=True)
        notify_id = str(uuid.uuid4())[:12]
        notify_data = {
            "id": notify_id,
            "source": "freecash_dashboard",
            "event": event_type,
            "message": message[:2000],
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }
        (notify_dir / f"auto_{notify_id}.json").write_text(json.dumps(notify_data))
    except Exception:
        pass

def _agent_gateway_notify(agent_id: str, status: str, agent_data: dict = None):
    """Send a gateway notification for important agent state changes."""
    agent_name = (agent_data or {}).get("name", agent_id)
    skill = (agent_data or {}).get("skill", "")
    offer = (agent_data or {}).get("offer_name", "")

    messages = {
        "in_progress": f"▶ {agent_name} started — {offer or skill}",
        "completed": f"✅ {agent_name} COMPLETED — {offer or skill}",
        "failed": f"❌ {agent_name} FAILED — {offer or skill}",
        "paused": f"⏸ {agent_name} paused — {offer or skill}",
        "stopped": f"⏹ {agent_name} stopped — {offer or skill}",
    }
    msg = messages.get(status, f"📊 {agent_name}: {status} — {offer or skill}")
    _gateway_notify(msg, f"agent_{status}")


# ── Auth helpers ────────────────────────────────────────────────────────
def _load_users() -> dict:
    data = _load_json("users")
    return data.get("users", {})

def verify_password(password: str, stored_hash: str) -> bool:
    """Verify a password against a pbkdf2:sha256 stored hash."""
    try:
        parts = stored_hash.split("$")
        # parts[0] = "pbkdf2:sha256:600000"
        iterations_str = parts[0].split(":")[2]
        salt = base64.b64decode(parts[1])
        expected = base64.b64decode(parts[2])
        dk = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, int(iterations_str))
        return dk == expected
    except Exception:
        return False

def _get_current_user():
    """Return user dict or None from API key header or session (query string rejected)."""
    # API key via header only — never accept ?api_key= (leaks in logs/Referer)
    # Priority: API key > session
    import sys
    print(f"DEBUG: _get_current_user called, session keys: {list(session.keys())}, headers: {dict(request.headers)}, cookies: {dict(request.cookies)}", file=sys.stderr)
    key = request.headers.get("X-API-Key", "")
    if key and key == API_KEY:
        scope = request.headers.get("X-API-Scope", "service")
        role = "admin" if scope == "admin" else "service"
        print(f"DEBUG: API key matched, returning api user", file=sys.stderr)
        return {"username": "api", "display_name": "API Client", "role": role, "via_api_key": True}

    # Session-based (browser)
    if "user" in session:
        username = session["user"]
        users = _load_users()
        return users.get(username)

    print(f"DEBUG: No user found, session: {dict(session)}, api_key: {request.headers.get('X-API-Key', 'missing')}", file=sys.stderr)
    return None

def login_required(f):
    """Decorator: require authenticated user. Redirects browser, returns 401 for API calls."""
    @wraps(f)
    def wrapped(*args, **kwargs):
        user = _get_current_user()
        if not user:
            # if it looks like an API call (Accept: application/json or X-Requested-With), return 401
            if request.headers.get("Accept", "").startswith("application/json") or \
               request.headers.get("X-Requested-With") == "XMLHttpRequest" or \
               request.path.startswith("/api/"):
                return jsonify({"error": "unauthorized", "message": "Login required"}), 401
            return redirect(url_for("login_page"))
        return f(*args, **kwargs)
    return wrapped

def admin_required(f):
    """Require admin role (on top of login)."""
    @wraps(f)
    @login_required
    def wrapped(*args, **kwargs):
        user = _get_current_user()
        if user and user.get("role") != "admin":
            return jsonify({"error": "forbidden", "message": "Admin role required"}), 403
        return f(*args, **kwargs)
    return wrapped


# CSRF + security headers
@app.before_request
def _csrf_protect():
    if not app.config.get("CSRF_ENABLED", True):
        return None
    if "csrf_token" not in session:
        session["csrf_token"] = secrets.token_hex(32)
    if request.method in ("POST", "PUT", "PATCH", "DELETE"):
        if request.headers.get("X-API-Key"):
            return None
        if request.path in ("/api/login", "/api/register"):
            return None
        token = (
            request.headers.get("X-CSRF-Token")
            or (request.get_json(silent=True) or {}).get("csrf_token")
            or request.form.get("csrf_token")
        )
        expected = session.get("csrf_token", "")
        if not token or not secrets.compare_digest(str(token), str(expected)):
            if request.path.startswith("/api/"):
                return jsonify({"error": "csrf_failed", "message": "Invalid CSRF token"}), 403
    return None


@app.after_request
def _security_headers(response):
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
    response.headers["Content-Security-Policy"] = (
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
    if app.config.get("SESSION_COOKIE_SECURE"):
        response.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
    if session.get("csrf_token"):
        response.headers["X-CSRF-Token"] = session["csrf_token"]
    return response


# ── Data Helpers ────────────────────────────────────────────────────────
def _load_json(name: str) -> dict:
    path = STORE_DIR / f"{name}.json"
    if not path.exists():
        return {}
    with open(path) as f:
        return json.load(f)

def _save_json(name: str, data: dict):
    path = STORE_DIR / f"{name}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)

# ── Per-user storage ───────────────────────────────────────────────────
def _user_dir(username: str) -> Path:
    return STORE_DIR / "users" / username

def _user_load(username: str, name: str) -> dict:
    path = _user_dir(username) / f"{name}.json"
    if not path.exists():
        return {}
    with open(path) as f:
        return json.load(f)

def _user_save(username: str, name: str, data: dict):
    path = _user_dir(username) / f"{name}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)

def _resolve_user(username: str, name: str) -> Path:
    """Resolve storage path: user-specific if exists, else global."""
    user_path = _user_dir(username) / f"{name}.json"
    if user_path.exists():
        return user_path
    global_path = STORE_DIR / f"{name}.json"
    return global_path

# ── Per-user store helpers (accounts, agents, wallets, crypto) ──────────
def _user_store(username: str, name: str) -> dict:
    """Load a per-user store dict. Returns the full JSON document (wraps in {name: ...}).
    For admin with ?all=1, loads from global store instead.
    For API key with admin scope, loads admin user's store.
    """
    from flask import request
    user = _get_current_user()
    if user and user.get("role") == "admin" and request and request.args.get("all") == "1":
        return _load_json(name)
    # If authenticated via API key with admin scope, use admin's store
    if user and user.get("via_api_key") and user.get("role") == "admin":
        import sys
        print(f"DEBUG: _user_store called with username={username}, name={name}, user={user}", file=sys.stderr)
        result = _user_load("admin", name)
        print(f"DEBUG: _user_load result keys: {list(result.keys()) if result else 'empty'}", file=sys.stderr)
        return result
    data = _user_load(username, name)
    if not data:
        # First time: return empty structure matching global format
        return {}
    return data

def _user_store_save(username: str, name: str, data: dict):
    """Save a per-user store dict."""
    _user_save(username, name, data)

def _get_current_username() -> str:
    """Get current user's username, or 'admin' as fallback."""
    user = _get_current_user()
    return user["username"] if user else "admin"

def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


# ══════════════════════════════════════════════════════════════════════════
#  Pages
# ══════════════════════════════════════════════════════════════════════════
@app.get("/login")
def login_page():
    return render_template("login.html")

# ── Skill Tree Definition ─────────────────────────────────────────────────
FREECASH_SKILL_TREE = {
    "name": "Freecash Automation",
    "root": "freecash-farming",
    "branches": {
        "freecash-farming": {
            "name": "Freecash Reward Farming",
            "icon": "🪙",
            "type": "platform",
            "reward_currency": "EUR",
            "children": ["mobile-gaming", "crypto-faucets", "web-offers", "freecash-scout"]
        },
        "freecash-scout": {
            "name": "Freecash Offer Scout",
            "icon": "🔍",
            "type": "agent",
            "skill": "freecash_agent",
            "reward": 0,
            "reward_currency": "EUR",
            "status": "active",
            "agents": ["agent_freecash"],
            "device": "localhost:9326",
            "children": []
        },
        "mobile-gaming": {
            "name": "Mobile Game Offers",
            "icon": "📱",
            "type": "category",
            "devices": ["cb39e2e9", "RF8M705VHEL"],
            "children": ["big-farm", "disney-solitaire", "dice-dreams", "monopoly-go", "bus-craze"]
        },
        "big-farm": {
            "name": "Big Farm Homestead",
            "icon": "🌾",
            "type": "offer",
            "skill": "big-farm-homestead-automation",
            "reward": 96.37,
            "reward_currency": "EUR",
            "status": "in_progress",
            "agents": ["agent_bf1", "agent_bf2", "agent_bf_completed"],
            "children": []
        },
        "disney-solitaire": {
            "name": "Disney Solitaire",
            "icon": "🃏",
            "type": "offer",
            "skill": "disney-solitaire-vision-automation",
            "reward": 952.00,
            "reward_currency": "EUR",
            "status": "in_progress",
            "agents": ["agent_ds1"],
            "children": []
        },
        "dice-dreams": {
            "name": "Dice Dreams",
            "icon": "🎲",
            "type": "offer",
            "skill": "dice-dreams-continuous",
            "reward": 35.45,
            "reward_currency": "EUR",
            "status": "completed",
            "agents": [],
            "children": []
        },
        "monopoly-go": {
            "name": "Monopoly Go",
            "icon": "🎩",
            "type": "offer",
            "skill": "mobile-collection-gaming",
            "reward": 0,
            "reward_currency": "EUR",
            "status": "pending",
            "agents": [],
            "children": []
        },
        "bus-craze": {
            "name": "Bus Craze",
            "icon": "🚌",
            "type": "offer",
            "skill": "bus-craze-automation",
            "reward": 96.64,
            "reward_currency": "EUR",
            "status": "in_progress",
            "agents": ["agent_bus_craze"],
            "device": "localhost:9326",
            "children": []
        },
        "crypto-faucets": {
            "name": "Crypto Faucet Claims",
            "icon": "₿",
            "type": "category",
            "children": ["sicodice-faucet", "bitvest-faucet"]
        },
        "sicodice-faucet": {
            "name": "Sicodice Faucet + Martingale",
            "icon": "🎰",
            "type": "offer",
            "skill": "dice-faucet",
            "reward": 33.00,
            "reward_currency": "USD",
            "status": "in_progress",
            "agents": ["agent_sicodice"],
            "children": []
        },
        "bitvest-faucet": {
            "name": "Bitvest Faucet",
            "icon": "💎",
            "type": "offer",
            "skill": "bitvest-dice",
            "reward": 15.00,
            "reward_currency": "USD",
            "status": "paused",
            "agents": ["agent_bitvest"],
            "children": []
        },
        "web-offers": {
            "name": "Web-Based Offers",
            "icon": "🌐",
            "type": "category",
            "children": ["surveys", "signups"]
        },
        "surveys": {
            "name": "Surveys",
            "icon": "📝",
            "type": "offer",
            "skill": "manual",
            "reward": 0,
            "reward_currency": "EUR",
            "status": "pending",
            "agents": [],
            "children": []
        },
        "signups": {
            "name": "Signup Offers",
            "icon": "✍️",
            "type": "offer",
            "skill": "manual",
            "reward": 0,
            "reward_currency": "EUR",
            "status": "pending",
            "agents": [],
            "children": []
        }
    },
    "infrastructure": {
        "devices": ["cb39e2e9", "RF8M705VHEL"],
        "wallet": "electrum-ltc",
        "address": "ltc1qya0urd9w388zf5f2hs8cy5sy0vjsap7k2k336n",
        "dashboard_port": 5050
    }
}


@app.get("/")
@login_required
def index():
    user = _get_current_user()

    # Enrich skill tree with live agent data
    import copy
    username = user["username"] if user else "admin"
    tree = copy.deepcopy(FREECASH_SKILL_TREE)
    agents_data = _user_store(username, "agents").get("agents", {})
    wallets_data = _user_store(username, "wallets").get("wallets", {})

    for node_id, node in tree["branches"].items():
        if node.get("type") == "offer":
            agent_ids = node.get("agents", [])
            total_progress = 0
            live_status = "pending"
            for aid in agent_ids:
                ag = agents_data.get(aid, {})
                if ag.get("status") == "in_progress":
                    live_status = "in_progress"
                    total_progress = max(total_progress, ag.get("progress", 0))
                elif ag.get("status") == "completed":
                    live_status = "completed"
                    total_progress = 100
                elif ag.get("status") == "paused" and live_status != "in_progress":
                    live_status = "paused"
            node["live_status"] = live_status
            node["live_progress"] = total_progress if total_progress > 0 else 0

    if "csrf_token" not in session:
        session["csrf_token"] = secrets.token_hex(32)

    return render_template("index.html",
        fc_user=json.dumps({
            "username": user["username"],
            "display_name": user["display_name"],
            "role": user["role"],
        }) if user else "null",
        skill_tree=json.dumps(tree),
        csrf_token=session.get("csrf_token", ""),
    )


# ══════════════════════════════════════════════════════════════════════════
#  API: Auth
# ══════════════════════════════════════════════════════════════════════════
@app.post("/api/login")
def api_login():
    body = request.get_json(silent=True) or {}
    username = (body.get("username") or "").strip().lower()
    password = body.get("password") or ""

    if not username or not password:
        return jsonify({"error": "missing_fields", "message": "Username and password required"}), 400

    if _is_locked_out(username):
        return jsonify({
            "error": "locked",
            "message": f"Too many failed attempts. Try again in {LOGIN_LOCKOUT_MINUTES} minutes.",
        }), 429

    users = _load_users()
    user = users.get(username)
    if not user or not verify_password(password, user["password_hash"]):
        _record_failed_login(username)
        return jsonify({"error": "invalid_credentials", "message": "Invalid username or password"}), 401

    _clear_failed_logins(username)
    session["user"] = username
    session.permanent = True
    if "csrf_token" not in session:
        session["csrf_token"] = secrets.token_hex(32)
    return jsonify({
        "username": user["username"],
        "display_name": user["display_name"],
        "role": user["role"],
        "csrf_token": session["csrf_token"],
    })

@app.post("/api/register")
def api_register():
    """Register a new account. Disabled by default — set ALLOW_OPEN_REGISTRATION=true."""
    if not ALLOW_OPEN_REGISTRATION:
        return jsonify({
            "error": "registration_disabled",
            "message": "Open registration is disabled. Ask an administrator to create your account.",
        }), 403

    body = request.get_json(silent=True) or {}
    username = (body.get("username") or "").strip().lower()
    password = body.get("password") or ""
    display_name = (body.get("display_name") or username).strip()

    # validate
    if not username or not password:
        return jsonify({"error": "missing_fields", "message": "Username and password required"}), 400
    if len(username) < 2 or len(username) > 32:
        return jsonify({"error": "invalid_username", "message": "Username must be 2-32 characters"}), 400
    if len(password) < MIN_PASSWORD_LENGTH:
        return jsonify({
            "error": "weak_password",
            "message": f"Password must be at least {MIN_PASSWORD_LENGTH} characters",
        }), 400
    if password.lower() in {"password", "freecash", "admin", "freecash123", "12345678"}:
        return jsonify({"error": "weak_password", "message": "Password is too common"}), 400
    if not any(c.isalpha() for c in password) or not any(c.isdigit() for c in password):
        return jsonify({"error": "weak_password", "message": "Password must include letters and numbers"}), 400
    if not username.replace("_", "").replace("-", "").isalnum():
        return jsonify({"error": "invalid_username", "message": "Username: only letters, numbers, _ and -"}), 400

    users_data = _load_json("users")
    users = users_data.get("users", {})

    if username in users:
        return jsonify({"error": "username_taken", "message": "Username already exists"}), 409

    # hash password
    salt = os.urandom(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, 600000)
    pw_hash = f"pbkdf2:sha256:600000${base64.b64encode(salt).decode()}${base64.b64encode(dk).decode()}"

    # first user is admin, rest are regular users
    role = "admin" if len(users) == 0 else "user"

    users[username] = {
        "username": username,
        "password_hash": pw_hash,
        "display_name": display_name,
        "role": role,
        "created_at": _now_iso(),
    }
    users_data["users"] = users
    _save_json("users", users_data)

    # auto-login
    session["user"] = username
    session.permanent = True
    session["csrf_token"] = secrets.token_hex(32)

    return jsonify({
        "username": username,
        "display_name": display_name,
        "role": role,
        "csrf_token": session["csrf_token"],
        "message": "Account created and logged in",
    }), 201


@app.post("/api/logout")
def api_logout():
    session.clear()
    return jsonify({"ok": True})

@app.get("/api/me")
def api_me():
    user = _get_current_user()
    if not user:
        return jsonify({"authenticated": False}), 401
    if "csrf_token" not in session:
        session["csrf_token"] = secrets.token_hex(32)
    return jsonify({
        "authenticated": True,
        "username": user["username"],
        "display_name": user["display_name"],
        "role": user["role"],
        "csrf_token": session.get("csrf_token"),
    })


@app.get("/api/health")
def api_health():
    """Unauthenticated health probe for Docker / load balancers."""
    return jsonify({
        "status": "ok",
        "service": "freecash-control-center",
        "version": "3.0.0",
    })


@app.get("/api/csrf")
def api_csrf():
    if "csrf_token" not in session:
        session["csrf_token"] = secrets.token_hex(32)
    return jsonify({"csrf_token": session["csrf_token"]})

@app.post("/api/change-password")
@login_required
def api_change_password():
    body = request.get_json(silent=True) or {}
    current = body.get("current_password", "")
    new = body.get("new_password", "")

    if not current or not new or len(new) < MIN_PASSWORD_LENGTH:
        return jsonify({
            "error": "invalid",
            "message": f"Password must be at least {MIN_PASSWORD_LENGTH} characters",
        }), 400
    if new.lower() in {"password", "freecash", "admin", "freecash123"}:
        return jsonify({"error": "weak_password", "message": "Password is too common"}), 400

    username = session["user"]
    users_data = _load_json("users")
    user = users_data.get("users", {}).get(username)
    if not user or not verify_password(current, user["password_hash"]):
        return jsonify({"error": "wrong_password", "message": "Current password is incorrect"}), 401

    # generate new hash
    salt = os.urandom(16)
    dk = hashlib.pbkdf2_hmac("sha256", new.encode(), salt, 600000)
    new_hash = f"pbkdf2:sha256:600000${base64.b64encode(salt).decode()}${base64.b64encode(dk).decode()}"
    user["password_hash"] = new_hash
    _save_json("users", users_data)
    return jsonify({"ok": True, "message": "Password changed successfully"})


# ══════════════════════════════════════════════════════════════════════════
#  API: Dashboard Summary
# ══════════════════════════════════════════════════════════════════════════
@app.get("/api/summary")
@login_required
def api_summary():
    username = _get_current_username()
    accounts = _user_store(username, "accounts").get("accounts", {})
    agents = _user_store(username, "agents").get("agents", {})
    wallets = _user_store(username, "wallets").get("wallets", {})

    total_earned = sum(w.get("total_earned", 0) for w in wallets.values())
    total_spent = sum(abs(w.get("total_spent", 0)) for w in wallets.values())
    total_pending = sum(w.get("pending_rewards", 0) for w in wallets.values())

    running = sum(1 for a in agents.values() if a["status"] == "in_progress")
    completed = sum(1 for a in agents.values() if a["status"] == "completed")
    paused = sum(1 for a in agents.values() if a["status"] == "paused")
    failed = sum(1 for a in agents.values() if a["status"] == "failed")

    return jsonify({
        "accounts": len(accounts),
        "active_accounts": sum(1 for a in accounts.values() if a["status"] == "active"),
        "agents_total": len(agents),
        "agents_running": running,
        "agents_completed": completed,
        "agents_paused": paused,
        "agents_failed": failed,
        "total_earned": round(total_earned, 2),
        "total_spent": round(total_spent, 2),
        "net_profit": round(total_earned - total_spent, 2),
        "total_pending": round(total_pending, 2),
        "updated_at": _now_iso(),
    })

# ══════════════════════════════════════════════════════════════════════════
#  API: Live System Status
# ══════════════════════════════════════════════════════════════════════════
@app.get("/api/system")
@login_required
def api_system():
    """Live system status — ADB devices, running processes. Config secrets are never returned."""
    try:
        result = system_scan(force=request.args.get("force") == "1")
        if not isinstance(result, dict):
            result = {"error": "scan_unavailable", "summary": {}, "adb_devices": [], "processes": []}
        # Frontend compatibility alias
        result.setdefault("devices", result.get("adb_devices") or [])
        try:
            cfg = json.loads(CONFIG_PATH.read_text()) if CONFIG_PATH.exists() else {}
        except Exception:
            cfg = {}
        user = _get_current_user()
        if user and user.get("role") == "admin":
            result["config"] = _admin_config_hints(cfg)
        else:
            result["config"] = _public_config(cfg)
        if user:
            uname = user.get("username") or "admin"
            if uname != "api":
                uset = _user_load(uname, "settings")
                result["config"]["_user_settings"] = {
                    k: v for k, v in (uset or {}).items()
                    if k not in ("api_keys", "passwords", "tokens")
                }
                if isinstance(uset, dict) and "notifications" in uset:
                    result["config"]["notifications"] = uset["notifications"]
        return jsonify(result)
    except Exception as exc:
        app.logger.exception("api_system failed")
        return jsonify({
            "error": str(exc),
            "summary": {"devices_online": 0, "automation_processes": 0},
            "adb_devices": [],
            "devices": [],
            "processes": [],
            "config": _public_config({}),
        }), 200


@app.get("/api/devices/<serial>/screenshot")
@login_required
def api_device_screenshot(serial: str):
    """Take a real-time screenshot from an ADB-connected device. Returns PNG image."""
    import subprocess, tempfile, os as _os

    # Validate serial — prevent path traversal
    if not serial or "/" in serial or ".." in serial:
        return jsonify({"error": "invalid serial"}), 400

    try:
        # Check device is connected
        devs = subprocess.check_output(["adb", "devices"], text=True, timeout=5)
        if serial not in devs or "offline" in devs.split(serial)[1][:20]:
            return jsonify({"error": f"device {serial} not connected"}), 404
    except Exception as e:
        return jsonify({"error": f"adb error: {e}"}), 500

    tmp = tempfile.NamedTemporaryFile(suffix=".png", delete=False)
    tmp_path = tmp.name
    tmp.close()

    try:
        subprocess.run(
            ["adb", "-s", serial, "exec-out", "screencap", "-p"],
            stdout=open(tmp_path, "wb"), timeout=10, check=True
        )
        with open(tmp_path, "rb") as f:
            data = f.read()
    except subprocess.CalledProcessError as e:
        return jsonify({"error": f"screencap failed: {e}"}), 500
    except subprocess.TimeoutExpired:
        return jsonify({"error": "screencap timed out"}), 504
    finally:
        try:
            _os.unlink(tmp_path)
        except Exception:
            pass

    return Response(
        data,
        mimetype="image/png",
        headers={
            "Cache-Control": "no-cache, no-store, must-revalidate",
            "X-Device-Serial": serial,
        },
    )


@app.post("/api/devices/<serial>/tap")
@login_required
def api_device_tap(serial: str):
    """Send a tap command to the device at given coordinates."""
    import subprocess

    if not serial or "/" in serial or ".." in serial:
        return jsonify({"error": "invalid serial"}), 400

    body = request.get_json(silent=True) or {}
    x = body.get("x")
    y = body.get("y")

    if x is None or y is None:
        return jsonify({"error": "x and y required"}), 400

    try:
        x = int(x)
        y = int(y)
    except (ValueError, TypeError):
        return jsonify({"error": "x and y must be integers"}), 400

    try:
        subprocess.run(
            ["adb", "-s", serial, "shell", "input", "tap", str(x), str(y)],
            timeout=5, check=True, capture_output=True, text=True
        )
        return jsonify({"ok": True, "serial": serial, "x": x, "y": y})
    except subprocess.CalledProcessError as e:
        return jsonify({"ok": False, "error": e.stderr.strip() if e.stderr else str(e)}), 500
    except subprocess.TimeoutExpired:
        return jsonify({"ok": False, "error": "tap timed out"}), 504


@app.post("/api/devices/<serial>/swipe")
@login_required
def api_device_swipe(serial: str):
    """Send a swipe command to the device."""
    import subprocess

    if not serial or "/" in serial or ".." in serial:
        return jsonify({"error": "invalid serial"}), 400

    body = request.get_json(silent=True) or {}
    x1 = body.get("x1")
    y1 = body.get("y1")
    x2 = body.get("x2")
    y2 = body.get("y2")
    duration = body.get("duration", 300)

    if None in (x1, y1, x2, y2):
        return jsonify({"error": "x1, y1, x2, y2 required"}), 400

    try:
        x1, y1, x2, y2, duration = int(x1), int(y1), int(x2), int(y2), int(duration)
    except (ValueError, TypeError):
        return jsonify({"error": "coordinates and duration must be integers"}), 400

    try:
        subprocess.run(
            ["adb", "-s", serial, "shell", "input", "swipe", str(x1), str(y1), str(x2), str(y2), str(duration)],
            timeout=10, check=True, capture_output=True, text=True
        )
        return jsonify({"ok": True, "serial": serial, "x1": x1, "y1": y1, "x2": x2, "y2": y2, "duration": duration})
    except subprocess.CalledProcessError as e:
        return jsonify({"ok": False, "error": e.stderr.strip() if e.stderr else str(e)}), 500
    except subprocess.TimeoutExpired:
        return jsonify({"ok": False, "error": "swipe timed out"}), 504


@app.post("/api/devices/<serial>/hold")
@login_required
def api_device_hold(serial: str):
    """Send a long-press (hold) command to the device."""
    import subprocess

    if not serial or "/" in serial or ".." in serial:
        return jsonify({"error": "invalid serial"}), 400

    body = request.get_json(silent=True) or {}
    x = body.get("x")
    y = body.get("y")
    duration = body.get("duration", 1000)

    if x is None or y is None:
        return jsonify({"error": "x and y required"}), 400

    try:
        x, y, duration = int(x), int(y), int(duration)
    except (ValueError, TypeError):
        return jsonify({"error": "x, y, duration must be integers"}), 400

    try:
        subprocess.run(
            ["adb", "-s", serial, "shell", "input", "swipe", str(x), str(y), str(x), str(y), str(duration)],
            timeout=10, check=True, capture_output=True, text=True
        )
        return jsonify({"ok": True, "serial": serial, "x": x, "y": y, "duration": duration})
    except subprocess.CalledProcessError as e:
        return jsonify({"ok": False, "error": e.stderr.strip() if e.stderr else str(e)}), 500
    except subprocess.TimeoutExpired:
        return jsonify({"ok": False, "error": "hold timed out"}), 504


# ── Device Management Endpoints ────────────────────────────────────────

@app.get("/api/devices")
@login_required
def api_devices_list():
    """List all ADB devices with status."""
    try:
        out = subprocess.check_output(["adb", "devices", "-l"], text=True, timeout=5)
        lines = out.strip().split("\n")
        devices = []
        for line in lines[1:]:
            if not line.strip():
                continue
            parts = line.split()
            serial = parts[0]
            status = parts[1] if len(parts) > 1 else "unknown"
            model = "Unknown"
            transport = ""
            for part in parts[2:]:
                if part.startswith("model:"):
                    model = part[6:]
                elif part.startswith("transport_id:"):
                    transport = part[13:]
            devices.append({
                "serial": serial,
                "status": status,
                "model": model,
                "transport_id": transport
            })
        return jsonify({"devices": devices})
    except Exception as e:
        return jsonify({"error": f"adb error: {e}", "devices": []}), 500


@app.post("/api/devices/<serial>/authorize")
@login_required
def api_device_authorize(serial: str):
    """Send authorization request to device (requires user to tap Allow on device)."""
    import subprocess
    if not serial or "/" in serial or ".." in serial:
        return jsonify({"error": "invalid serial"}), 400
    try:
        # This just wakes the device and shows the auth dialog
        subprocess.run(["adb", "-s", serial, "shell", "echo", "auth_request"], timeout=3, check=True)
        return jsonify({"ok": True, "serial": serial, "message": "Authorization dialog triggered on device. Tap Allow on device."})
    except subprocess.CalledProcessError as e:
        return jsonify({"ok": False, "error": e.stderr.strip() if e.stderr else str(e)}), 500
    except subprocess.TimeoutExpired:
        return jsonify({"ok": False, "error": "timeout"}), 504


@app.post("/api/devices/authorize-all")
@login_required
def api_devices_authorize_all():
    """Send authorization to all unauthorized devices."""
    import subprocess
    try:
        out = subprocess.check_output(["adb", "devices"], text=True, timeout=5)
        lines = out.strip().split("\n")
        unauthorized = []
        for line in lines[1:]:
            if not line.strip():
                continue
            parts = line.split()
            if len(parts) >= 2 and parts[1] == "unauthorized":
                unauthorized.append(parts[0])
        for serial in unauthorized:
            subprocess.run(["adb", "-s", serial, "shell", "echo", "auth_request"], timeout=3, check=False)
        return jsonify({"ok": True, "count": len(unauthorized), "devices": unauthorized})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@app.post("/api/devices/screenshot-all")
@login_required
def api_devices_screenshot_all():
    """Take screenshots of all connected devices."""
    import subprocess, tempfile, os as _os
    try:
        out = subprocess.check_output(["adb", "devices"], text=True, timeout=5)
        lines = out.strip().split("\n")
        count = 0
        for line in lines[1:]:
            if not line.strip():
                continue
            parts = line.split()
            if len(parts) >= 2 and parts[1] == "device":
                serial = parts[0]
                tmp = tempfile.NamedTemporaryFile(suffix=".png", delete=False, prefix=f"shot_{serial}_")
                tmp_path = tmp.name
                tmp.close()
                try:
                    subprocess.run(["adb", "-s", serial, "exec-out", "screencap", "-p"], stdout=open(tmp_path, "wb"), timeout=10, check=True)
                    count += 1
                except subprocess.CalledProcessError:
                    pass
                finally:
                    try:
                        _os.unlink(tmp_path)
                    except Exception:
                        pass
        return jsonify({"ok": True, "count": count})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@app.post("/api/freecash/push")
@login_required
def api_freecash_push():
    """Push Freecash app + auth to device."""
    import subprocess
    body = request.get_json(silent=True) or {}
    device = body.get("device", "cb39e2e9")
    try:
        # Install/Update Freecash app
        subprocess.run(["adb", "-s", device, "install", "-r", "freecash.apk"], timeout=60, check=False)
        # Launch Freecash
        subprocess.run(["adb", "-s", device, "shell", "monkey", "-p", "com.freecash.app", "-c", "android.intent.category.LAUNCHER", "1"], timeout=10, check=False)
        return jsonify({"ok": True, "message": "Freecash pushed and launched on device"})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@app.post("/api/config")
@admin_required
def api_config_update():
    """Update dashboard configuration — admin only. Secrets should prefer env vars."""
    user = _get_current_user()
    username = user["username"]
    body = request.get_json(silent=True) or {}

    # System-level config
    try:
        cfg = json.loads(CONFIG_PATH.read_text()) if CONFIG_PATH.exists() else {}
    except Exception:
        cfg = {}

    sys_changed = []
    for section in ["2captcha", "vmos", "freecash", "openrouter"]:
        if section in body:
            if section == "freecash":
                cfg.setdefault("freecash", {})["cookies"] = body["freecash"]
            elif section == "vmos":
                v = body["vmos"]
                cfg.setdefault("vmos", {}).update({
                    k: v for k, v in v.items() if k in ("api_key", "session_token", "username", "password", "payment_address")
                })
            elif section == "2captcha":
                cfg["2captcha"] = {"api_key": body["2captcha"].get("api_key", "")}
            elif section == "openrouter":
                # Save API key AND model preferences
                or_body = body["openrouter"]
                cfg.setdefault("openrouter", {})["api_key"] = or_body.get("api_key", "")
                if "policy_model" in or_body:
                    cfg["openrouter"]["policy_model"] = or_body["policy_model"]
                if "brain_model" in or_body:
                    cfg["openrouter"]["brain_model"] = or_body["brain_model"]
                if "policy_api_url" in or_body:
                    cfg["openrouter"]["policy_api_url"] = or_body["policy_api_url"]
                if "brain_api_url" in or_body:
                    cfg["openrouter"]["brain_api_url"] = or_body["brain_api_url"]
            sys_changed.append(section)

    if "freecash_cookies" in body:
        try:
            cookies = json.loads(body["freecash_cookies"]) if isinstance(body["freecash_cookies"], str) else body["freecash_cookies"]
            cfg.setdefault("freecash", {})["cookies"] = cookies
            sys_changed.append("freecash_cookies")
        except Exception:
            pass

    if sys_changed:
        CONFIG_PATH.write_text(json.dumps(cfg, indent=2))

    # Per-user preferences (notifications, personal overrides)
    user_changed = []
    if "notifications" in body:
        uset = _user_load(username, "settings")
        uset["notifications"] = body["notifications"]
        _user_save(username, "settings", uset)
        user_changed.append("notifications")

    # Also accept personal 2captcha/vmos keys in user settings
    for key in ["2captcha_key", "vmos_session"]:
        if key in body:
            uset = _user_load(username, "settings")
            uset[key] = body[key]
            _user_save(username, "settings", uset)
            user_changed.append(key)

    sse_publish("config_updated", {"changed": sys_changed + user_changed, "username": username})
    return jsonify({"ok": True, "changed": sys_changed + user_changed})


@app.get("/api/config/openrouter")
@login_required
def api_config_openrouter():
    """Get OpenRouter configuration including available models and defaults."""
    try:
        cfg = json.loads(CONFIG_PATH.read_text()) if CONFIG_PATH.exists() else {}
    except Exception:
        cfg = {}
    
    or_cfg = cfg.get("openrouter", {})
    
    # Default OpenRouter models (matching frontend zetaProviders)
    default_policy_models = [
        {"value": "openrouter/qwen-2.5-7b-instruct", "label": "Qwen 2.5 7B Instruct"},
        {"value": "openrouter/qwen-2.5-14b-instruct", "label": "Qwen 2.5 14B Instruct"},
        {"value": "openrouter/qwen-2.5-32b-instruct", "label": "Qwen 2.5 32B Instruct"},
        {"value": "openrouter/phi-3.5-mini-instruct", "label": "Phi-3.5 Mini Instruct"},
        {"value": "openrouter/gemma-2-2b-it", "label": "Gemma 2 2B IT"},
        {"value": "openrouter/llama-3.1-8b-instruct", "label": "Llama 3.1 8B Instruct"},
        {"value": "openrouter/nemotron-3-ultra", "label": "Nemotron 3 Ultra"},
        {"value": "openrouter/mistral-7b-instruct", "label": "Mistral 7B Instruct"},
        {"value": "openrouter/zephyr-7b-beta", "label": "Zephyr 7B Beta"}
    ]
    
    default_brain_models = [
        {"value": "openrouter/qwen-2.5-32b-instruct", "label": "Qwen 2.5 32B Instruct"},
        {"value": "openrouter/qwen-2.5-72b-instruct", "label": "Qwen 2.5 72B Instruct"},
        {"value": "openrouter/llama-3.1-70b-instruct", "label": "Llama 3.1 70B Instruct"},
        {"value": "openrouter/llama-3.1-405b-instruct", "label": "Llama 3.1 405B Instruct"},
        {"value": "openrouter/nemotron-3-ultra", "label": "Nemotron 3 Ultra"},
        {"value": "openrouter/claude-3.5-sonnet", "label": "Claude 3.5 Sonnet"},
        {"value": "openrouter/gpt-4o", "label": "GPT-4o"},
        {"value": "openrouter/gpt-4o-mini", "label": "GPT-4o Mini"}
    ]
    
    default_local_policy_models = [
        {"value": "qwen2.5-7b-instruct", "label": "Qwen 2.5 7B Instruct"},
        {"value": "qwen2.5-14b-instruct", "label": "Qwen 2.5 14B Instruct"},
        {"value": "phi-3.5-mini-instruct", "label": "Phi-3.5 Mini Instruct"},
        {"value": "gemma-2-2b-it", "label": "Gemma 2 2B IT"},
        {"value": "llama-3.1-8b-instruct", "label": "Llama 3.1 8B Instruct"},
        {"value": "mistral-7b-instruct", "label": "Mistral 7B Instruct"},
        {"value": "zephyr-7b-beta", "label": "Zephyr 7B Beta"}
    ]
    
    default_local_brain_models = [
        {"value": "qwen2.5-32b-instruct", "label": "Qwen 2.5 32B Instruct"},
        {"value": "qwen2.5-72b-instruct", "label": "Qwen 2.5 72B Instruct"},
        {"value": "llama-3.1-70b-instruct", "label": "Llama 3.1 70B Instruct"},
        {"value": "llama-3.1-405b-instruct", "label": "Llama 3.1 405B Instruct"},
        {"value": "nemotron-3-ultra", "label": "Nemotron 3 Ultra"}
    ]
    
    return jsonify({
        "configured": bool(or_cfg.get("api_key") or os.environ.get("OPENROUTER_API_KEY")),
        "api_key": or_cfg.get("api_key", "")[-4:] if or_cfg.get("api_key") else "",
        "policy_model": or_cfg.get("policy_model", "openrouter/qwen-2.5-7b-instruct"),
        "brain_model": or_cfg.get("brain_model", "openrouter/qwen-2.5-32b-instruct"),
        "policy_api_url": or_cfg.get("policy_api_url", "https://openrouter.ai/api/v1"),
        "brain_api_url": or_cfg.get("brain_api_url", "https://openrouter.ai/api/v1"),
        "policy_models": default_policy_models,
        "brain_models": default_brain_models,
        "local": {
            "policy_models": default_local_policy_models,
            "brain_models": default_local_brain_models,
            "policy_api_url": "http://localhost:8080/v1",
            "brain_api_url": "http://localhost:8081/v1"
        }
    })

# ══════════════════════════════════════════════════════════════════════════
#  API: Freecash Live Data
# ══════════════════════════════════════════════════════════════════════════
@app.get("/api/freecash/live")
@login_required
def api_freecash_live():
    """Return last cached Freecash balance and offer data."""
    cached = load_cached_data()
    if not cached:
        return jsonify({"available": False, "message": "No data yet. Run /api/freecash/sync first."})
    return jsonify(cached)

@app.post("/api/freecash/sync")
@login_required
def api_freecash_sync():
    """Trigger a Freecash data sync from a device or web."""
    body = request.get_json(silent=True) or {}
    device_id = body.get("device_id", "cb39e2e9")
    mode = body.get("mode", "quick")
    balance_data = body.get("balance_data")  # agent passes scraped data back

    # If agent already scraped and is posting results, save them
    if balance_data:
        result = save_scrape_result(balance_data)
        sse_publish("freecash_updated", {"balance": balance_data.get("balance")})
        return jsonify({"saved": True, "data": result})

    # Otherwise, return instructions for the agent to follow
    if mode == "full":
        instructions = get_sync_instructions(device_id)
    else:
        instructions = quick_balance_instruction(device_id)

    return jsonify({
        "mode": mode,
        "instructions": instructions,
        "hint": "Follow instructions (screenshot + vision_analyze), then POST results back here with balance_data",
    })

@app.post("/api/freecash/balance")
@login_required
def api_freecash_balance():
    """Quick endpoint: agent posts balance directly."""
    body = request.get_json(silent=True) or {}
    balance = body.get("balance")
    if balance is None:
        return jsonify({"error": "balance required"}), 400

    data = {
        "balance": float(balance),
        "currency": body.get("currency", "EUR"),
        "source": "vision_scrape",
        "synced_at": _now_iso(),
    }
    save_scrape_result(data)
    sse_publish("freecash_updated", {"balance": float(balance)})

    # Auto-update the wallet for acc_main
    username = _get_current_username()
    wallets = _user_store(username, "wallets")
    wallet = wallets.get("wallets", {}).get("acc_main")
    if wallet:
        wallet["freecash_live_balance"] = float(balance)
        wallet["freecash_last_sync"] = _now_iso()
        _user_store_save(username, "wallets", wallets)

    return jsonify({"saved": True, "balance": float(balance)})

# ══════════════════════════════════════════════════════════════════════════
#  API: Crypto Wallet
# ══════════════════════════════════════════════════════════════════════════
@app.get("/api/crypto")
@login_required
def api_crypto():
    """Full crypto snapshot: balances, tx history, LTC/EUR rate."""
    return jsonify(crypto_snapshot())

@app.get("/api/crypto/wallets")
@login_required
def api_crypto_wallets():
    """List tracked wallet addresses (per-user)."""
    username = _get_current_username()
    data = _user_load(username, "crypto_wallets")
    return jsonify(data)

@app.post("/api/crypto/add")
@login_required
def api_crypto_add():
    """Add a wallet address to track (per-user)."""
    body = request.get_json(silent=True) or {}
    name = body.get("name", "").strip()
    address = body.get("address", "").strip()
    if not name or not address:
        return jsonify({"error": "name and address required"}), 400
    username = _get_current_username()
    data = _user_load(username, "crypto_wallets")
    data[name] = {
        "name": name, "address": address,
        "coin": body.get("coin", "LTC"), "label": body.get("label", ""),
        "added": _now_iso(),
    }
    _user_save(username, "crypto_wallets", data)
    sse_publish("crypto_updated", {"action": "add", "name": name})
    return jsonify({"ok": True, "name": name, "address": address})

@app.post("/api/crypto/remove")
@login_required
def api_crypto_remove():
    """Remove a tracked wallet (per-user)."""
    body = request.get_json(silent=True) or {}
    name = body.get("name", "").strip()
    if not name:
        return jsonify({"error": "name required"}), 400
    username = _get_current_username()
    data = _user_load(username, "crypto_wallets")
    if name in data:
        del data[name]
        _user_save(username, "crypto_wallets", data)
    sse_publish("crypto_updated", {"action": "remove", "name": name})
    return jsonify({"removed": True})

@app.get("/api/crypto/rate")
@login_required
def api_crypto_rate():
    return jsonify({"ltc_eur": ltc_eur_rate()})


@app.post("/api/crypto/send")
@admin_required
def api_crypto_send():
    """Send LTC via Electrum-LTC daemon — admin only."""
    if CRYPTO_SEND_REQUIRES_ADMIN:
        user = _get_current_user()
        if not user or user.get("role") != "admin":
            return jsonify({"ok": False, "error": "Admin role required for crypto send"}), 403

    body = request.get_json(silent=True) or {}
    address = (body.get("address") or "").strip()
    try:
        amount = float(body.get("amount", 0))
    except (TypeError, ValueError):
        return jsonify({"ok": False, "error": "Invalid amount"}), 400

    if not address:
        return jsonify({"ok": False, "error": "Destination address required"}), 400
    if amount <= 0:
        return jsonify({"ok": False, "error": "Invalid amount"}), 400

    fee = body.get("fee")
    try:
        fee = float(fee) if fee else None
    except (TypeError, ValueError):
        fee = None

    # Never default to a hardcoded wallet password
    password = body.get("password") or os.environ.get("ELECTRUM_WALLET_PASSWORD", "")
    if not password:
        return jsonify({"ok": False, "error": "Wallet password required"}), 400

    try:
        from crypto_wallet import electrum_payto_send
        result = electrum_payto_send(address, amount, password, fee)
        if result.get("ok"):
            username = _get_current_username()
            tx = {
                "timestamp": _now_iso(),
                "type": "withdrawal",
                "amount": -amount,
                "source": "electrum-ltc",
                "description": f"Sent {amount} LTC to {address[:12]}...",
                "skill": "wallet",
                "txid": result.get("txid", ""),
            }
            _record_tx(username, tx)
            sse_publish("crypto_updated", {"event": "sent", "amount": amount, "address": address[:12]})
        return jsonify(result)
    except ImportError:
        return jsonify({"ok": False, "error": "crypto_wallet module not available"}), 500
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500

# ══════════════════════════════════════════════════════════════════════════
#  API: Freecash Offers Database
# ══════════════════════════════════════════════════════════════════════════
def _normalize_offers_payload(raw) -> dict:
    """Normalize freecash_offers.json (object or list) to {offers: [...]}."""
    offers = []
    if isinstance(raw, list):
        offers = [o for o in raw if isinstance(o, dict)]
    elif isinstance(raw, dict):
        if isinstance(raw.get("offers"), list):
            offers = [o for o in raw["offers"] if isinstance(o, dict)]
        else:
            for key, val in raw.items():
                if not isinstance(val, dict):
                    continue
                item = dict(val)
                item.setdefault("id", key)
                item.setdefault("title", item.get("name") or key)
                item.setdefault("game_name", item.get("name") or key)
                reward_eur = item.get("reward_eur")
                if reward_eur is None:
                    reward_eur = item.get("reward_value")
                if reward_eur is None and isinstance(item.get("reward"), str):
                    import re as _re
                    m = _re.search(r"([\d.]+)", item["reward"])
                    reward_eur = float(m.group(1)) if m else 0
                try:
                    item["reward_eur"] = float(reward_eur or 0)
                except (TypeError, ValueError):
                    item["reward_eur"] = 0.0
                offers.append(item)
    offers.sort(key=lambda o: o.get("reward_eur", 0), reverse=True)
    return {"offers": offers, "count": len(offers)}


@app.get("/api/offers")
@login_required
def api_offers():
    """Return the compiled Freecash offers database."""
    offers_path = STORE_DIR / "freecash_offers.json"
    if not offers_path.exists():
        return jsonify({"offers": [], "count": 0, "message": "No offers database yet"})
    try:
        raw = json.loads(offers_path.read_text(encoding="utf-8"))
    except Exception:
        return jsonify({"offers": [], "count": 0, "message": "Offers file unreadable"})
    return jsonify(_normalize_offers_payload(raw))


# ══════════════════════════════════════════════════════════════════════════
#  API: Accounts
# ══════════════════════════════════════════════════════════════════════════
@app.get("/api/accounts")
@login_required
def api_accounts():
    username = _get_current_username()
    data = _user_store(username, "accounts")
    return jsonify(data)

@app.get("/api/accounts/<account_id>")
@login_required
def api_account(account_id: str):
    username = _get_current_username()
    data = _user_store(username, "accounts")
    acct = data.get("accounts", {}).get(account_id)
    if not acct:
        return jsonify({"error": "not found"}), 404
    return jsonify(acct)

@app.post("/api/accounts")
@login_required
def api_account_create():
    username = _get_current_username()
    body = request.get_json(silent=True) or {}
    name = (body.get("name") or "").strip()
    if not name:
        return jsonify({"error": "missing_name", "message": "Account name is required"}), 400

    data = _user_store(username, "accounts")
    accounts = data.setdefault("accounts", {})

    base_id = "".join(c if c.isalnum() else "_" for c in name.lower()).strip("_") or "account"
    account_id = f"acc_{base_id}"
    n = 2
    while account_id in accounts:
        account_id = f"acc_{base_id}_{n}"
        n += 1

    device_id = (body.get("device_id") or "").strip()
    email = (body.get("email") or "").strip()
    now = _now_iso()
    accounts[account_id] = {
        "id": account_id,
        "name": name,
        "email": email,
        "device_id": device_id,
        "device_name": device_id or "Unassigned",
        "status": "active",
        "created_at": now,
        "updated_at": now,
        "total_earned": 0,
        "current_balance": 0,
        "currency": "EUR",
        "notes": "",
        "freecash_balance": 0,
    }
    _user_store_save(username, "accounts", data)

    wallet_data = _user_store(username, "wallets")
    wallets = wallet_data.setdefault("wallets", {})
    if account_id not in wallets:
        wallets[account_id] = {
            "account_id": account_id,
            "account_name": name,
            "total_earned": 0,
            "total_spent": 0,
            "current_balance": 0,
            "pending_rewards": 0,
            "currency": "EUR",
            "transaction_count": 0,
            "transactions": [],
        }
        _user_store_save(username, "wallets", wallet_data)

    sse_publish("account_updated", {"account_id": account_id, "action": "created"})
    return jsonify({"ok": True, "account": accounts[account_id]}), 201


@app.patch("/api/accounts/<account_id>")
@login_required
def api_account_update(account_id: str):
    username = _get_current_username()
    data = _user_store(username, "accounts")
    acct = data.get("accounts", {}).get(account_id)
    if not acct:
        return jsonify({"error": "not found"}), 404
    body = request.get_json(silent=True) or {}
    for key in ("status", "proxy", "notes", "device_id"):
        if key in body:
            acct[key] = body[key]
    acct["updated_at"] = _now_iso()
    _user_store_save(username, "accounts", data)
    sse_publish("account_updated", {"account_id": account_id, "changes": body})
    return jsonify(acct)


# ══════════════════════════════════════════════════════════════════════════
#  API: Agents
# ══════════════════════════════════════════════════════════════════════════
@app.get("/api/agents")
@login_required
def api_agents():
    username = _get_current_username()
    data = _user_store(username, "agents")
    account_id = request.args.get("account_id")
    agents = data.get("agents", {})
    if account_id:
        agents = {k: v for k, v in agents.items() if v["account_id"] == account_id}
    return jsonify({"agents": agents})

@app.get("/api/agents/<agent_id>")
@login_required
def api_agent(agent_id: str):
    username = _get_current_username()
    data = _user_store(username, "agents")
    agent = data.get("agents", {}).get(agent_id)
    if not agent:
        return jsonify({"error": "not found"}), 404
    return jsonify(agent)

@app.patch("/api/agents/<agent_id>")
@login_required
def api_agent_update(agent_id: str):
    username = _get_current_username()
    data = _user_store(username, "agents")
    agent = data.get("agents", {}).get(agent_id)
    if not agent:
        return jsonify({"error": "not found"}), 404
    body = request.get_json(silent=True) or {}
    updatable = (
        "status", "progress", "current_step", "last_action",
        "cycle_count", "cards_drawn", "stars_earned",
        "error_count", "last_error", "estimated_completion",
    )
    for key in updatable:
        if key in body:
            agent[key] = body[key]
    agent["updated_at"] = _now_iso()
    _user_store_save(username, "agents", data)
    sse_publish("agent_updated", {"agent_id": agent_id, "changes": body})
    # Gateway notification for important status changes
    if "status" in body:
        _agent_gateway_notify(agent_id, body["status"], agent)
    return jsonify(agent)

@app.post("/api/agents/<agent_id>/log")
@login_required
def api_agent_log(agent_id: str):
    username = _get_current_username()
    data = _user_store(username, "agents")
    agent = data.get("agents", {}).get(agent_id)
    if not agent:
        return jsonify({"error": "not found"}), 404
    body = request.get_json(silent=True) or {}
    entry = {
        "timestamp": body.get("timestamp", _now_iso()),
        "level": body.get("level", "INFO"),
        "message": body.get("message", ""),
    }
    agent.setdefault("logs", []).append(entry)
    if len(agent["logs"]) > 50:
        agent["logs"] = agent["logs"][-50:]
    _user_store_save(username, "agents", data)
    sse_publish("agent_log", {"agent_id": agent_id, "entry": entry})
    # Gateway notification for errors
    if entry.get("level") == "ERROR":
        _gateway_notify(f"❌ {agent_id}: {entry.get('message', 'Unknown error')[:200]}", "agent_error")
    return jsonify(entry)

@app.post("/api/agents/<agent_id>/start")
@login_required
def api_agent_start(agent_id: str):
    username = _get_current_username()
    data = _user_store(username, "agents")
    agent = data.get("agents", {}).get(agent_id)
    if not agent:
        return jsonify({"error": "not found"}), 404

    # Launch actual process via agent_launcher
    launch_result = launcher_start(agent_id)
    if "error" in launch_result:
        # Fall back to status-only change if launcher fails
        agent["status"] = "in_progress"
    else:
        agent["status"] = "in_progress"
        agent["_pid"] = launch_result.get("pid")
    agent["updated_at"] = _now_iso()
    _user_store_save(username, "agents", data)
    sse_publish("agent_updated", {"agent_id": agent_id, "status": "in_progress", "launch": launch_result})
    _agent_gateway_notify(agent_id, "in_progress", agent)
    return jsonify({"agent": agent, "launch": launch_result})


@app.post("/api/agents/<agent_id>/pause")
@login_required
def api_agent_pause(agent_id: str):
    username = _get_current_username()
    data = _user_store(username, "agents")
    agent = data.get("agents", {}).get(agent_id)
    if not agent:
        return jsonify({"error": "not found"}), 404

    # Kill the running process
    stop_result = launcher_stop(agent_id)
    agent["status"] = "paused"
    agent["updated_at"] = _now_iso()
    agent.pop("_pid", None)
    _user_store_save(username, "agents", data)
    sse_publish("agent_updated", {"agent_id": agent_id, "status": "paused"})
    _agent_gateway_notify(agent_id, "paused", agent)
    return jsonify({"agent": agent, "stop": stop_result})


@app.post("/api/agents/<agent_id>/stop")
@login_required
def api_agent_stop(agent_id: str):
    username = _get_current_username()
    data = _user_store(username, "agents")
    agent = data.get("agents", {}).get(agent_id)
    if not agent:
        return jsonify({"error": "not found"}), 404

    # Kill the running process
    stop_result = launcher_stop(agent_id)
    agent["status"] = "stopped"
    agent["updated_at"] = _now_iso()
    agent.pop("_pid", None)
    _user_store_save(username, "agents", data)
    sse_publish("agent_updated", {"agent_id": agent_id, "status": "stopped"})
    _agent_gateway_notify(agent_id, "stopped", agent)
    return jsonify({"agent": agent, "stop": stop_result})


@app.get("/api/agents/running")
@login_required
def api_agents_running():
    """List agents with live running processes."""
    return jsonify(launcher_list())


@app.get("/api/timetable")
@login_required
def api_timetable():
    """Return the completion timetable for all accounts."""
    timetable_path = BASE_DIR / "store" / "timetable.json"
    if not timetable_path.exists():
        return jsonify({"error": "timetable not generated yet"}), 404
    try:
        data = json.loads(timetable_path.read_text())
        return jsonify(data)
    except Exception:
        return jsonify({"error": "parse error"}), 500


# ══════════════════════════════════════════════════════════════════════════
#  API: Action Queue (per-device game action swarm)
# ══════════════════════════════════════════════════════════════════════════

ACTIONS_FILE = BASE_DIR / "store" / "actions.json"


def _load_actions() -> dict:
    if not ACTIONS_FILE.exists():
        return {"actions": [], "next_id": 1}
    return json.loads(ACTIONS_FILE.read_text())


def _save_actions(data: dict):
    ACTIONS_FILE.parent.mkdir(parents=True, exist_ok=True)
    ACTIONS_FILE.write_text(json.dumps(data, indent=2))


@app.get("/api/actions")
@login_required
def api_actions_list():
    """List queued actions per device."""
    data = _load_actions()
    # Group by device
    by_device = {}
    for a in data.get("actions", []):
        dev = a.get("device", "unknown")
        by_device.setdefault(dev, []).append(a)
    return jsonify({"actions": data.get("actions", []), "by_device": by_device})


@app.post("/api/actions")
@login_required
def api_actions_add():
    """Queue a new action for a device."""
    body = request.get_json(silent=True) or {}
    device = body.get("device", "").strip()
    game = body.get("game", "").strip()
    prompt = body.get("prompt", "").strip()

    if not device or not prompt:
        return jsonify({"error": "device and prompt required"}), 400

    data = _load_actions()
    action = {
        "id": data["next_id"],
        "device": device,
        "game": game,
        "prompt": prompt,
        "status": "pending",
        "created_at": _now_iso(),
        "result": None,
    }
    data.setdefault("actions", []).append(action)
    data["next_id"] += 1
    _save_actions(data)
    sse_publish("action_queued", {"device": device, "action": action})
    return jsonify(action)


@app.delete("/api/actions/<int:action_id>")
@login_required
def api_actions_delete(action_id: int):
    """Remove a queued action."""
    data = _load_actions()
    before = len(data.get("actions", []))
    data["actions"] = [a for a in data.get("actions", []) if a["id"] != action_id]
    if len(data["actions"]) == before:
        return jsonify({"error": "not found"}), 404
    _save_actions(data)
    sse_publish("action_removed", {"action_id": action_id})
    return jsonify({"ok": True})


@app.post("/api/actions/deploy")
@login_required
def api_actions_deploy():
    """Spawn subagents for all pending actions. Runs in background."""
    body = request.get_json(silent=True) or {}
    device_filter = body.get("device", "").strip()

    data = _load_actions()
    pending = [a for a in data.get("actions", []) if a["status"] == "pending"]
    if device_filter:
        pending = [a for a in pending if a["device"] == device_filter]

    if not pending:
        return jsonify({"ok": False, "error": "no pending actions"})

    # Mark as running
    for a in pending:
        a["status"] = "running"
        a["started_at"] = _now_iso()
    _save_actions(data)
    sse_publish("actions_deployed", {"count": len(pending), "device": device_filter or "all"})

    # Push each action to the gateway (Hermes agent will pick it up)
    import threading

    def push_to_gateway():
        for a in pending:
            try:
                # Push command to gateway queue
                gw_body = json.dumps({
                    "device": a.get("device", ""),
                    "game": a.get("game", ""),
                    "prompt": a.get("prompt", ""),
                    "priority": 1,
                }).encode()
                gw_req = Request(f"http://127.0.0.1:5050/api/gateway/cmd",
                                data=gw_body,
                                headers={"Content-Type": "application/json",
                                         "X-API-Key": API_KEY})
                resp = urlopen(gw_req, timeout=5)
                gw_result = json.loads(resp.read())
                a["gateway_id"] = gw_result.get("id")
                a["status"] = "dispatched"
            except Exception as e:
                a["status"] = "failed"
                a["result"] = f"gateway push failed: {e}"
            a["dispatched_at"] = _now_iso()
            _save_actions(data)
            sse_publish("action_completed", {"id": a["id"], "status": a["status"]})

    threading.Thread(target=push_to_gateway, daemon=True).start()

    return jsonify({"ok": True, "deployed": len(pending),
                    "actions": [{"id": a["id"], "device": a["device"], "game": a["game"]}
                               for a in pending]})


@app.post("/api/actions/clear")
@login_required
def api_actions_clear():
    """Clear all completed/failed actions."""
    data = _load_actions()
    data["actions"] = [a for a in data.get("actions", [])
                       if a["status"] in ("pending", "running")]
    _save_actions(data)
    sse_publish("actions_cleared", {})
    return jsonify({"ok": True, "remaining": len(data["actions"])})


# ══════════════════════════════════════════════════════════════════════════
#  API: Gateway — bridge between dashboard and Hermes agent sessions
# ══════════════════════════════════════════════════════════════════════════

GATEWAY_CMD_FILE = BASE_DIR / "store" / "gateway_cmd.json"
GATEWAY_RESULT_FILE = BASE_DIR / "store" / "gateway_result.json"


def _load_gateway_cmds() -> dict:
    if not GATEWAY_CMD_FILE.exists():
        return {"commands": [], "next_id": 1}
    return json.loads(GATEWAY_CMD_FILE.read_text())


def _save_gateway_cmds(data: dict):
    GATEWAY_CMD_FILE.parent.mkdir(parents=True, exist_ok=True)
    GATEWAY_CMD_FILE.write_text(json.dumps(data, indent=2))


def _load_gateway_results() -> dict:
    if not GATEWAY_RESULT_FILE.exists():
        return {"results": {}}
    return json.loads(GATEWAY_RESULT_FILE.read_text())


def _save_gateway_results(data: dict):
    GATEWAY_RESULT_FILE.parent.mkdir(parents=True, exist_ok=True)
    GATEWAY_RESULT_FILE.write_text(json.dumps(data, indent=2))


@app.post("/api/gateway/cmd")
@login_required
def api_gateway_push():
    """Dashboard pushes a command for the Hermes agent to execute."""
    body = request.get_json(silent=True) or {}
    device = body.get("device", "").strip()
    game = body.get("game", "").strip()
    prompt = body.get("prompt", "").strip()
    priority = body.get("priority", 0)

    if not prompt:
        return jsonify({"error": "prompt required"}), 400

    data = _load_gateway_cmds()
    cmd = {
        "id": data["next_id"],
        "device": device,
        "game": game,
        "prompt": prompt,
        "priority": priority,
        "status": "pending",
        "created_at": _now_iso(),
    }
    data.setdefault("commands", []).append(cmd)
    data["next_id"] += 1
    _save_gateway_cmds(data)
    sse_publish("gateway_cmd_queued", {"id": cmd["id"], "device": device})
    return jsonify(cmd)


@app.get("/api/gateway/cmd/pending")
@login_required
def api_gateway_pending():
    """Agent polls this to get the next pending command."""
    data = _load_gateway_cmds()
    pending = [c for c in data.get("commands", []) if c["status"] == "pending"]
    if not pending:
        return jsonify({"commands": [], "has_pending": False})

    # Return highest priority first, then oldest
    pending.sort(key=lambda c: (-c.get("priority", 0), c["id"]))
    return jsonify({"commands": pending, "has_pending": True, "count": len(pending)})


@app.post("/api/gateway/cmd/<int:cmd_id>/claim")
@login_required
def api_gateway_claim(cmd_id: int):
    """Agent claims a command before executing it."""
    data = _load_gateway_cmds()
    for c in data.get("commands", []):
        if c["id"] == cmd_id and c["status"] == "pending":
            c["status"] = "running"
            c["claimed_at"] = _now_iso()
            _save_gateway_cmds(data)
            sse_publish("gateway_cmd_claimed", {"id": cmd_id})
            return jsonify(c)
    return jsonify({"error": "not found or already claimed"}), 404


@app.post("/api/gateway/result")
@login_required
def api_gateway_result():
    """Agent posts the result of executing a command."""
    body = request.get_json(silent=True) or {}
    cmd_id = body.get("cmd_id")
    status = body.get("status", "completed")
    output = body.get("output", "")
    error = body.get("error", "")
    device = body.get("device", "")
    game = body.get("game", "")

    if cmd_id is None:
        return jsonify({"error": "cmd_id required"}), 400

    # Update command status
    cmd_data = _load_gateway_cmds()
    for c in cmd_data.get("commands", []):
        if c["id"] == cmd_id:
            c["status"] = status
            c["result"] = output[:2000] if output else error[:2000]
            c["finished_at"] = _now_iso()
            _save_gateway_cmds(cmd_data)
            break

    # Store detailed result
    results = _load_gateway_results()
    results["results"][str(cmd_id)] = {
        "cmd_id": cmd_id,
        "status": status,
        "output": output[:5000] if output else "",
        "error": error[:2000] if error else "",
        "device": device,
        "game": game,
        "finished_at": _now_iso(),
    }
    _save_gateway_results(results)
    sse_publish("gateway_result", {"cmd_id": cmd_id, "status": status})
    return jsonify({"ok": True, "cmd_id": cmd_id})


@app.get("/api/gateway/result/<int:cmd_id>")
@login_required
def api_gateway_get_result(cmd_id: int):
    """Dashboard reads the result of a command."""
    results = _load_gateway_results()
    r = results.get("results", {}).get(str(cmd_id))
    if not r:
        # Check command status
        cmd_data = _load_gateway_cmds()
        for c in cmd_data.get("commands", []):
            if c["id"] == cmd_id:
                return jsonify({"cmd_id": cmd_id, "status": c["status"],
                                "result": c.get("result", ""),
                                "pending": c["status"] in ("pending", "running")})
        return jsonify({"error": "not found"}), 404
    return jsonify(r)


@app.get("/api/gateway/status")
@login_required
def api_gateway_status():
    """Quick gateway health check — pending/running/done counts."""
    data = _load_gateway_cmds()
    cmds = data.get("commands", [])
    return jsonify({
        "pending": sum(1 for c in cmds if c["status"] == "pending"),
        "running": sum(1 for c in cmds if c["status"] == "running"),
        "completed": sum(1 for c in cmds if c["status"] == "completed"),
        "failed": sum(1 for c in cmds if c["status"] == "failed"),
        "total": len(cmds),
    })


# ══════════════════════════════════════════════════════════════════════════
#  API: Wallets
# ══════════════════════════════════════════════════════════════════════════
@app.get("/api/wallets")
@login_required
def api_wallets():
    username = _get_current_username()
    data = _user_store(username, "wallets")
    return jsonify(data)

@app.get("/api/wallets/<account_id>")
@login_required
def api_wallet(account_id: str):
    username = _get_current_username()
    data = _user_store(username, "wallets")
    wallet = data.get("wallets", {}).get(account_id)
    if not wallet:
        return jsonify({"error": "not found"}), 404
    return jsonify(wallet)

@app.post("/api/wallets/<account_id>/transaction")
@login_required
def api_wallet_add_transaction(account_id: str):
    username = _get_current_username()
    data = _user_store(username, "wallets")
    wallet = data.get("wallets", {}).get(account_id)
    if not wallet:
        return jsonify({"error": "not found"}), 404
    body = request.get_json(silent=True) or {}
    tx = {
        "id": body.get("id") or f"tx_{uuid.uuid4().hex[:8]}",
        "type": body.get("type", "reward"),
        "amount": body.get("amount", 0),
        "currency": body.get("currency", wallet.get("currency", "EUR")),
        "source": body.get("source", "Unknown"),
        "timestamp": body.get("timestamp", _now_iso()),
        "status": body.get("status", "confirmed"),
        "skill": body.get("skill"),
        "agent_id": body.get("agent_id"),
    }
    wallet.setdefault("transactions", []).insert(0, tx)
    wallet["transaction_count"] = len(wallet["transactions"])

    earned = sum(t["amount"] for t in wallet["transactions"] if t["type"] == "reward" and t["status"] == "confirmed")
    spent  = sum(abs(t["amount"]) for t in wallet["transactions"] if t["type"] == "purchase" and t["status"] == "confirmed")
    pending = sum(t["amount"] for t in wallet["transactions"] if t["status"] == "pending")
    wallet["total_earned"] = round(earned, 2)
    wallet["total_spent"] = round(spent, 2)
    wallet["current_balance"] = round(earned - spent, 2)
    wallet["pending_rewards"] = round(pending, 2)
    _user_store_save(username, "wallets", data)
    sse_publish("wallet_updated", {"account_id": account_id, "transaction": tx, "balance": wallet["current_balance"]})
    return jsonify(tx)


# ══════════════════════════════════════════════════════════════════════════
#  API: VMOS Cloud — Device Management, ADB Tunnels, Agent Summoning
# ══════════════════════════════════════════════════════════════════════════
try:
    from vmos_manager import get_orchestrator, _load_vmos_devices, _save_vmos_devices, _load_json_store
except ImportError:
    get_orchestrator = lambda: None
    _load_vmos_devices = lambda: {"devices": {}, "tunnels": {}}
    _save_vmos_devices = lambda d: None
    _load_json_store = lambda n: {}


@app.get("/api/vmos/health")
@login_required
def api_vmos_health():
    """Quick VMOS API connectivity test."""
    orch = get_orchestrator()
    if not orch:
        return jsonify({"ok": False, "configured": False, "error": "vmos_manager not loaded"})
    result = orch.health_check()
    return jsonify(result)


@app.post("/api/vmos/login")
@login_required
def api_vmos_login():
    """Login to VMOS Cloud and save session token.
    Uses stored credentials from config.json if none provided in request body.
    """
    body = request.get_json(silent=True) or {}
    username = body.get("username", "").strip()
    password = body.get("password", "").strip()

    # Fallback to stored credentials
    cfg = _load_config()
    vmos_cfg = cfg.get("vmos", {})
    if not username:
        username = vmos_cfg.get("username", "")
    if not password:
        password = vmos_cfg.get("password", "")

    if not username or not password:
        return jsonify({"ok": False, "error": "No VMOS credentials — configure in Settings or provide username/password"}), 400

    orch = get_orchestrator()
    if not orch:
        return jsonify({"ok": False, "error": "vmos_manager not loaded"}), 500

    result = orch.client.login(username, password)
    if result.get("ok"):
        sse_publish("vmos_updated", {"event": "login", "ok": True})
    return jsonify(result)


@app.get("/api/vmos/devices")
@login_required
def api_vmos_devices():
    """List all VMOS devices — merged cloud + local tracking data, per-user."""
    user = _get_current_user()
    username = user["username"]
    orch = get_orchestrator()
    if not orch:
        data = _load_vmos_devices()
        return jsonify({"ok": True, "cached": True, **data})

    force_refresh = request.args.get("refresh") == "1"
    if force_refresh:
        result = orch.refresh_devices()
    else:
        data = _load_vmos_devices()
        devices = data.get("devices", {})
        # Overlay per-user device tracking
        user_devices = _user_load(username, "vmos_devices").get("devices", {})
        for pad_code, udev in user_devices.items():
            if pad_code in devices:
                devices[pad_code].update(udev)
            else:
                devices[pad_code] = udev
        for pad_code in devices:
            devices[pad_code]["tunnel_active"] = orch.tunnel_mgr.status(pad_code).get("connected", False)
        result = {"ok": True, "devices": devices, "count": len(devices)}

    return jsonify(result)


@app.post("/api/vmos/devices/<pad_code>/summon")
@login_required
def api_vmos_summon(pad_code: str):
    """Summon a device + agent — full flow: ADB → tunnel → connect → launch."""
    body = request.get_json(silent=True) or {}

    agent_config = None
    if body.get("skill"):
        agent_config = {
            "skill": body.get("skill", ""),
            "account_id": body.get("account_id", "acc_vmos"),
            "offer_name": body.get("offer_name", "VMOS Offer"),
            "task_description": body.get("task_description", "Automated completion"),
            "reward_amount": float(body.get("reward_amount", 0)),
            "reward_currency": body.get("reward_currency", "EUR"),
        }

    orch = get_orchestrator()
    if not orch:
        return jsonify({"ok": False, "error": "vmos_manager not loaded"}), 500

    result = orch.summon_device(pad_code, agent_config)
    if result.get("ok"):
        sse_publish("vmos_updated", {"event": "summon", "pad_code": pad_code, "ok": True})
    return jsonify(result)


@app.post("/api/vmos/devices/<pad_code>/enable-adb")
@login_required
def api_vmos_enable_adb(pad_code: str):
    """Enable online ADB on a VMOS device."""
    orch = get_orchestrator()
    if not orch:
        return jsonify({"ok": False, "error": "vmos_manager not loaded"}), 500
    result = orch.client.enable_adb(pad_code)
    # Mask sensitive SSH credentials in response
    if result.get("ok") and "ssh_password" in result:
        result["ssh_password"] = "***"
    return jsonify(result)


@app.post("/api/vmos/devices/<pad_code>/tunnel")
@login_required
def api_vmos_tunnel_establish(pad_code: str):
    """Establish SSH tunnel for ADB access. Requires ADB already enabled."""
    orch = get_orchestrator()
    if not orch:
        return jsonify({"ok": False, "error": "vmos_manager not loaded"}), 500

    # First get connection info
    adb_info = orch.client.enable_adb(pad_code)
    if not adb_info.get("ok"):
        return jsonify(adb_info), 400

    result = orch.tunnel_mgr.establish(
        pad_code=pad_code,
        ssh_host=adb_info["ssh_host"],
        ssh_port=int(adb_info["ssh_port"]),
        ssh_user=adb_info["ssh_user"],
        ssh_password=adb_info["ssh_password"],
    )
    if result.get("ok"):
        # Save to user's device store
        user = _get_current_user()
        username = user["username"]
        udata = _user_load(username, "vmos_devices")
        udata.setdefault("devices", {})
        udata["devices"].setdefault(pad_code, {})
        udata["devices"][pad_code]["local_serial"] = result.get("device_serial", "")
        udata["devices"][pad_code]["tunnel_active"] = True
        _user_save(username, "vmos_devices", udata)
        # Also save to global
        data = _load_vmos_devices()
        data["devices"].setdefault(pad_code, {})
        data["devices"][pad_code]["local_serial"] = result.get("device_serial", "")
        data["devices"][pad_code]["tunnel_active"] = True
        _save_vmos_devices(data)
        sse_publish("vmos_updated", {"event": "tunnel", "pad_code": pad_code, "ok": True, "username": username})
    return jsonify(result)


@app.post("/api/vmos/devices/<pad_code>/teardown")
@login_required
def api_vmos_tunnel_teardown(pad_code: str):
    """Kill SSH tunnel and disconnect ADB for a device."""
    orch = get_orchestrator()
    if not orch:
        return jsonify({"ok": False, "error": "vmos_manager not loaded"}), 500

    orch.tunnel_mgr.teardown(pad_code)

    data = _load_vmos_devices()
    if pad_code in data.get("devices", {}):
        data["devices"][pad_code]["tunnel_active"] = False
        data["devices"][pad_code]["local_serial"] = ""
        _save_vmos_devices(data)

    sse_publish("vmos_updated", {"event": "teardown", "pad_code": pad_code, "ok": True})
    return jsonify({"ok": True, "message": f"Tunnel for {pad_code} torn down"})


@app.post("/api/vmos/devices/<pad_code>/reboot")
@login_required
def api_vmos_reboot(pad_code: str):
    """Reboot a VMOS device."""
    orch = get_orchestrator()
    if not orch:
        return jsonify({"ok": False, "error": "vmos_manager not loaded"}), 500
    result = orch.client.reboot(pad_code)
    if result.get("ok"):
        sse_publish("vmos_updated", {"event": "reboot", "pad_code": pad_code, "ok": True})
    return jsonify(result)


@app.post("/api/vmos/devices/<pad_code>/reset")
@login_required
def api_vmos_reset(pad_code: str):
    """Factory reset a VMOS device (destructive!)."""
    orch = get_orchestrator()
    if not orch:
        return jsonify({"ok": False, "error": "vmos_manager not loaded"}), 500
    result = orch.client.reset(pad_code)
    if result.get("ok"):
        sse_publish("vmos_updated", {"event": "reset", "pad_code": pad_code, "ok": True})
    return jsonify(result)


@app.post("/api/vmos/devices/<pad_code>/screenshot")
@login_required
def api_vmos_screenshot(pad_code: str):
    """Take a screenshot of a VMOS device. Returns image bytes."""
    orch = get_orchestrator()
    if not orch:
        return jsonify({"ok": False, "error": "vmos_manager not loaded"}), 500

    result = orch.client.screenshot(pad_code)
    if not result.get("ok"):
        return jsonify(result), 502

    return Response(
        result["image"],
        mimetype=result.get("content_type", "image/png"),
        headers={"Cache-Control": "max-age=5", "X-Pad-Code": pad_code},
    )


@app.post("/api/vmos/devices/<pad_code>/launch-agent")
@login_required
def api_vmos_launch_agent(pad_code: str):
    """Launch an automation agent on a VMOS device via cron job."""
    body = request.get_json(silent=True) or {}

    skill = body.get("skill", "")
    if not skill:
        return jsonify({"ok": False, "error": "skill is required"}), 400

    orch = get_orchestrator()
    if not orch:
        return jsonify({"ok": False, "error": "vmos_manager not loaded"}), 500

    # Get device serial from tunnel or local store
    data = _load_vmos_devices()
    device_info = data.get("devices", {}).get(pad_code, {})
    device_serial = device_info.get("local_serial", "")

    if not device_serial:
        # Try tunnel status
        status = orch.tunnel_mgr.status(pad_code)
        device_serial = status.get("device_serial", "")

    if not device_serial:
        return jsonify({
            "ok": False,
            "error": "No ADB connection for this device. Enable ADB and establish tunnel first.",
            "hint": f"POST /api/vmos/devices/{pad_code}/summon to do it all at once.",
        }), 400

    # Get available agent configs from skill tree
    agent_config = {
        "skill": skill,
        "account_id": body.get("account_id", "acc_vmos"),
        "offer_name": body.get("offer_name", f"{skill} on {pad_code}"),
        "task_description": body.get("task_description", "Automated offer completion"),
        "reward_amount": float(body.get("reward_amount", 0)),
        "reward_currency": body.get("reward_currency", "EUR"),
        "device_serial": device_serial,
    }

    from vmos_manager import launch_agent_on_device
    result = launch_agent_on_device(pad_code, agent_config)

    if result.get("ok"):
        sse_publish("vmos_updated", {
            "event": "agent_launched",
            "pad_code": pad_code,
            "agent_id": result.get("agent_id"),
            "ok": True,
        })

    return jsonify(result)


@app.get("/api/vmos/tunnels")
@login_required
def api_vmos_tunnels():
    """List all active SSH tunnels."""
    orch = get_orchestrator()
    if not orch:
        return jsonify({"tunnels": []})
    return jsonify({"tunnels": orch.tunnel_mgr.list_active()})


# ── Legacy status alias (backward compat) ──────────────────────────────
@app.get("/api/vmos/status")
@login_required
def api_vmos_status():
    """Backward-compat: redirects to health + devices summary."""
    orch = get_orchestrator()
    if not orch:
        return jsonify({"ok": False, "configured": False, "error": "vmos_manager not loaded"})

    health = orch.health_check()
    data = _load_vmos_devices()
    devices = data.get("devices", {})

    return jsonify({
        "ok": health.get("ok", False),
        "configured": health.get("configured", False),
        "device_count": len(devices),
        "devices": list(devices.values())[:5],
        "active_tunnels": len(orch.tunnel_mgr.list_active()),
        "message": health.get("error") or "VMOS ready",
    })


# ══════════════════════════════════════════════════════════════════════════
#  API: VMOS Purchase Plans & LTC Payment
# ══════════════════════════════════════════════════════════════════════════

from vmos_manager import electrum_pay_litecoin as _electrum_pay_ltc

# ── Config helpers cached in app module ──────────────────────────────────
def _load_config():
    """Load config.json, cached for the request."""
    try:
        return json.loads(CONFIG_PATH.read_text()) if CONFIG_PATH.exists() else {}
    except Exception:
        return {}

def _save_config(cfg: dict):
    """Save config.json atomically."""
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    CONFIG_PATH.write_text(json.dumps(cfg, indent=2))

# ── Plans ───────────────────────────────────────────────────────────────
@app.get("/api/vmos/plans")
@login_required
def api_vmos_plans():
    """List available VMOS device purchase plans. Uses fallback data when API is down."""
    orch = get_orchestrator()
    if orch:
        result = orch.client.get_plans()
        if result.get("ok") and result.get("plans") and len(result["plans"]) > 0:
            return jsonify(result)

    # Fallback: use hardcoded plans from config (scraped from VMOS pricing page)
    cfg = _load_config()
    fallback = cfg.get("vmos", {}).get("fallback_plans", [])
    if fallback:
        return jsonify({"ok": True, "plans": fallback, "count": len(fallback), "source": "fallback"})
    return jsonify({"ok": False, "error": "No plans available — VMOS API down and no fallback data"}), 502


# ── Orders ──────────────────────────────────────────────────────────────
@app.get("/api/vmos/orders")
@login_required
def api_vmos_orders():
    """List VMOS purchase orders."""
    orch = get_orchestrator()
    if not orch:
        return jsonify({"ok": False, "error": "vmos_manager not loaded"}), 500

    result = orch.client.get_orders()
    if not result.get("ok"):
        return jsonify(result), 502
    return jsonify(result)


# ── Purchase (with LTC wallet hook) ─────────────────────────────────────
@app.post("/api/vmos/purchase")
@admin_required
def api_vmos_purchase():
    """Purchase a VMOS plan (admin only).

    Body: { plan_id, plan_name, amount_cny, duration_days, payment_method }
    payment_method: "ltc_wallet" (default) or "manual"

    When ltc_wallet: calculates LTC amount from CoinGecko rate and pays via
    electrum-ltc daemon to the configured VMOS payment address.
    """
    body = request.get_json(silent=True) or {}
    plan_id = body.get("plan_id", "").strip()
    plan_name = body.get("plan_name", "VMOS Plan")
    amount_cny = float(body.get("amount_cny", 0))
    duration_days = int(body.get("duration_days", 30))
    payment_method = body.get("payment_method", "manual")

    if not plan_id:
        return jsonify({"ok": False, "error": "plan_id is required"}), 400

    orch = get_orchestrator()
    client_ok = bool(orch and orch.client.session_token)

    # Step 1: Create the order on VMOS
    order = None
    if client_ok:
        result = orch.client.create_order(plan_id)
        if result.get("ok"):
            order = result
        else:
            order = {"ok": False, "error": result.get("error"), "code": result.get("code")}

    # Step 2: Crypto payment if requested
    crypto_result = None
    ltc_amount = 0.0
    eur_amount = 0.0

    if payment_method == "ltc_wallet":
        # Get LTC/EUR rate
        from crypto_wallet import ltc_eur_rate
        rate_eur = ltc_eur_rate()

        # Plan prices are in USD — convert to EUR then LTC
        currency = body.get("currency", "USD")
        if currency == "CNY":
            eur_per_unit = 0.13  # ~1 CNY ≈ 0.13 EUR
        else:
            eur_per_unit = 0.92  # ~1 USD ≈ 0.92 EUR
        eur_amount = round(amount_cny * eur_per_unit, 2)
        ltc_amount = round(eur_amount / rate_eur, 6) if rate_eur > 0 else 0

        # Get VMOS payment address from config
        cfg = _load_config()
        pay_addr = cfg.get("vmos", {}).get("payment_address", "").strip()

        if not pay_addr:
            # Fallback: first electrum address
            from crypto_wallet import electrum_listaddresses
            addrs = electrum_listaddresses()
            pay_addr = addrs[0] if addrs else ""

        if not pay_addr:
            crypto_result = {"ok": False, "error": "No payment address configured. Set it in Settings > API Keys."}
        elif ltc_amount <= 0:
            crypto_result = {"ok": False, "error": f"Cannot pay: LTC amount = {ltc_amount} (rate={rate_eur})"}
        else:
            # Check balance
            from crypto_wallet import electrum_getbalance
            bal = electrum_getbalance()
            confirmed = bal.get("confirmed_ltc", 0) if bal else 0

            if confirmed < ltc_amount:
                crypto_result = {
                    "ok": False,
                    "error": f"Insufficient balance: have {confirmed:.6f} LTC, need {ltc_amount:.6f} LTC (€{eur_amount:.2f})",
                    "balance_ltc": confirmed,
                    "needed_ltc": ltc_amount,
                }
            else:
                # Execute payment
                pay_result = _electrum_pay_ltc(pay_addr, ltc_amount)
                if pay_result.get("ok"):
                    crypto_result = {
                        "ok": True,
                        "txid": pay_result.get("txid"),
                        "amount_ltc": ltc_amount,
                        "eur_value": eur_amount,
                        "fee_ltc": pay_result.get("fee_ltc", 0),
                        "recipient": pay_addr[:12] + "...",
                    }
                    # Record VMOS purchase as wallet transaction
                    _record_vmos_purchase(plan_name, amount_cny, ltc_amount, eur_amount, pay_result.get("txid"))
                else:
                    crypto_result = pay_result

    # Build response
    response = {
        "ok": bool(order and order.get("ok")) if client_ok else True,
        "plan": {"id": plan_id, "name": plan_name, "amount_cny": amount_cny, "duration_days": duration_days},
        "order": order,
        "payment": {
            "method": payment_method,
            "eur_equivalent": eur_amount,
            "ltc_equivalent": ltc_amount,
        },
        "crypto": crypto_result,
    }
    sse_publish("vmos_updated", {"event": "purchase", "plan": plan_name, "ok": response["ok"]})
    return jsonify(response)


@app.post("/api/vmos/payment-address")
@login_required
def api_vmos_payment_address():
    """Set VMOS payment address for LTC payments. Body: { address }."""
    body = request.get_json(silent=True) or {}
    address = body.get("address", "").strip()
    if not address:
        return jsonify({"ok": False, "error": "address is required"}), 400
    cfg = _load_config()
    cfg.setdefault("vmos", {})["payment_address"] = address
    _save_config(cfg)
    return jsonify({"ok": True, "payment_address": address})


def _record_vmos_purchase(plan_name: str, amount_cny: float, ltc: float, eur: float, txid: str):
    """Record a VMOS purchase as a wallet transaction for the first account."""
    try:
        username = _get_current_username()
        accounts_data = _user_store(username, "accounts")
        accounts = accounts_data.get("accounts", [])
        if not accounts:
            return
        acct = accounts[0]
        acid = acct.get("id", "vmos")
        wallet_data = _user_store(username, "wallets")
        wallet = wallet_data.get(acid, {
            "transactions": [], "spent": 0, "income": 0,
            "withdrawn": 0, "pending_rewards": 0
        })

        wallet.setdefault("spent", 0)
        wallet.setdefault("transactions", [])
        wallet["spent"] += eur
        wallet["transactions"].append({
            "id": str(uuid.uuid4())[:8],
            "type": "purchase",
            "amount": eur,
            "description": f"VMOS: {plan_name} ({amount_cny} CNY) — {ltc:.6f} LTC",
            "txid": txid,
            "timestamp": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
            "skill": "vmos-purchase",
        })
        wallet_data[acid] = wallet
        _user_store_save(username, "wallets", wallet_data)
        sse_publish("wallet_updated", {"account_id": acid, "type": "vmos_purchase", "amount_ltc": ltc})
    except Exception:
        pass  # non-critical


# ══════════════════════════════════════════════════════════════════════════
#  API: VMOS Wallet & Recharge — per-user
# ══════════════════════════════════════════════════════════════════════════

@app.get("/api/vmos/wallet")
@login_required
def api_vmos_wallet():
    """Get VMOS Cloud wallet balance + pending recharges."""
    try:
        from vmos_manager import VMOSClient
        client = VMOSClient()
        orders = client.get_orders()
        if not orders.get("ok"):
            return jsonify({"balance_usd": 0, "pending_count": 0, "orders": [],
                          "error": orders.get("error", "VMOS API unavailable")})
        
        pending = [o for o in orders.get("orders", []) if o.get("status") in ("Waiting for payment", "pending")]
        # Balance is derived from completed recharges (VMOS doesn't expose balance via API)
        completed = [o for o in orders.get("orders", []) if o.get("paid")]
        balance = sum(o.get("amount", 0) for o in completed)
        
        return jsonify({
            "balance_usd": balance,
            "pending_count": len(pending),
            "pending_orders": pending[:5],
            "recent_orders": orders.get("orders", [])[:10]
        })
    except Exception as e:
        return jsonify({"balance_usd": 0, "pending_count": 0, "error": str(e)})


@app.post("/api/vmos/recharge")
@admin_required
def api_vmos_recharge():
    """Recharge VMOS wallet via LTC payment (admin only).
    Body: { amount_usd, payment_method }
    Creates VMOS order, then sends LTC via Electrum to configured address."""
    body = request.get_json(silent=True) or {}
    try:
        amount_usd = float(body.get("amount_usd", 0))
    except (TypeError, ValueError):
        return jsonify({"ok": False, "error": "Invalid amount"}), 400
    
    if amount_usd < 1:
        return jsonify({"ok": False, "error": "Minimum $1.00"}), 400
    
    payment_method = body.get("payment_method", "ltc_wallet")
    
    # Step 1: Create recharge order on VMOS (if API available)
    order = {"ok": False, "error": "VMOS API unavailable"}
    try:
        from vmos_manager import VMOSClient
        client = VMOSClient()
        # Try to create a recharge order - VMOS might use a specific plan ID for wallet topup
        # Fall back to direct LTC payment if API fails
        result = client.create_order("wallet_recharge")  # may not work
        if result.get("ok"):
            order = result
    except Exception:
        pass
    
    # Step 2: Calculate LTC amount
    rate = ltc_eur_rate()
    eur_amount = amount_usd * 0.92  # approximate USD to EUR
    ltc_amount = eur_amount / rate if rate > 0 else 0
    
    if ltc_amount <= 0:
        return jsonify({"ok": False, "error": f"Cannot calculate LTC amount (rate={rate})"}), 400
    
    # Step 3: Send LTC via Electrum
    crypto_result = {"ok": False, "error": "Payment not configured"}
    try:
        from crypto_wallet import electrum_payto_send
        cfg = _load_config()
        pay_addr = cfg.get("vmos", {}).get("payment_address", "").strip()
        
        if not pay_addr:
            crypto_result = {"ok": False, "error": "No VMOS payment address configured. Set in Settings > API Keys."}
        else:
            # Check balance
            snap = full_snapshot() if 'full_snapshot' in dir() else __import__('crypto_wallet').full_snapshot()
            electrum_bal = snap.get("electrum", {}).get("confirmed_ltc", 0) if snap else 0
            
            if electrum_bal < ltc_amount:
                crypto_result = {"ok": False, 
                               "error": f"Insufficient LTC. Have {electrum_bal:.6f}, need {ltc_amount:.6f}"}
            else:
                pay_result = electrum_payto_send(pay_addr, ltc_amount)
                if pay_result.get("ok"):
                    crypto_result = {
                        "ok": True,
                        "txid": pay_result.get("txid", ""),
                        "amount_ltc": round(ltc_amount, 8),
                        "eur_value": round(eur_amount, 2),
                        "address": pay_addr[:16] + "..."
                    }
                    # Record as transaction
                    _record_vmos_purchase(
                        f"Wallet Recharge ${amount_usd:.2f}", 
                        amount_usd, ltc_amount, eur_amount, 
                        pay_result.get("txid", "")
                    )
                else:
                    crypto_result = {"ok": False, "error": pay_result.get("error", "Payment failed")}
    except Exception as e:
        crypto_result = {"ok": False, "error": f"Payment error: {str(e)}"}
    
    response = {
        "ok": True,
        "amount_usd": amount_usd,
        "ltc_amount": round(ltc_amount, 8),
        "eur_amount": round(eur_amount, 2),
        "order": order,
        "crypto": crypto_result,
    }
    sse_publish("vmos_updated", {"event": "recharge", "ok": crypto_result.get("ok")})
    return jsonify(response)


# ══════════════════════════════════════════════════════════════════════════
#  API: VMOS Accounts Management (Account Creator) — per-user
# ══════════════════════════════════════════════════════════════════════════
VMOS_ACCOUNTS_PATH = STORE_DIR / "vmos_accounts.json"

def _load_vmos_accounts() -> dict:
    if VMOS_ACCOUNTS_PATH.exists():
        try:
            return json.loads(VMOS_ACCOUNTS_PATH.read_text())
        except Exception:
            pass
    return {}

def _save_vmos_accounts(data: dict):
    VMOS_ACCOUNTS_PATH.parent.mkdir(parents=True, exist_ok=True)
    VMOS_ACCOUNTS_PATH.write_text(json.dumps(data, indent=2))

def _get_vmos_accounts_for(user: dict) -> dict:
    """Get VMOS accounts: per-user for non-admin, global for admin."""
    username = user["username"]
    if user.get("role") == "admin":
        # Admin with ?all=1 sees global; otherwise own
        return _load_vmos_accounts() if request.args.get("all") == "1" else _user_load(username, "vmos_accounts")
    return _user_load(username, "vmos_accounts")


@app.get("/api/vmos/accounts")
@login_required
def api_vmos_accounts():
    """List VMOS Cloud accounts — user-specific, admins see all with ?all=1."""
    user = _get_current_user()
    accounts = _get_vmos_accounts_for(user)
    return jsonify({"accounts": accounts, "count": len(accounts)})


@app.post("/api/vmos/accounts")
@login_required
def api_vmos_create_account():
    """Create a new VMOS Cloud account (background)."""
    body = request.get_json(silent=True) or {}
    email_prefix = body.get("email_prefix", "").strip() or None
    headless = body.get("headless", True)
    user = _get_current_user()
    username = user["username"]

    cmd = [sys.executable, str(BASE_DIR / "vmos_account_creator.py"),
           "--count", "1", "--json", "--username", username]
    if not headless:
        cmd.append("--no-headless")
    if email_prefix:
        cmd.extend(["--email-prefix", email_prefix])

    import subprocess as sp
    try:
        sp.Popen(cmd, stdout=sp.DEVNULL, stderr=sp.DEVNULL, start_new_session=True)
        sse_publish("vmos_updated", {"event": "account_creating", "ok": True, "username": username})
        return jsonify({"ok": True, "message": "Account creation started in background."})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@app.delete("/api/vmos/accounts/<email>")
@login_required
def api_vmos_delete_account(email: str):
    """Delete a VMOS Cloud account from the user's store."""
    user = _get_current_user()
    username = user["username"]
    accounts = _user_load(username, "vmos_accounts")
    # Also check global store for admin
    if email not in accounts and user.get("role") == "admin":
        accounts = _load_vmos_accounts()
        if email in accounts:
            del accounts[email]
            _save_vmos_accounts(accounts)
            sse_publish("vmos_updated", {"event": "account_deleted", "email": email})
            return jsonify({"ok": True, "deleted": email})
    if email in accounts:
        del accounts[email]
        _user_save(username, "vmos_accounts", accounts)
        sse_publish("vmos_updated", {"event": "account_deleted", "email": email, "username": username})
        return jsonify({"ok": True, "deleted": email})
    return jsonify({"ok": False, "error": "Account not found"}), 404


@app.post("/api/vmos/accounts/<email>/use")
@login_required
def api_vmos_use_account(email: str):
    """Set a VMOS account as the active session."""
    user = _get_current_user()
    username = user["username"]
    accounts = _user_load(username, "vmos_accounts")
    acc = accounts.get(email)
    if not acc or not acc.get("session_token"):
        # Try global store
        accounts = _load_vmos_accounts()
        acc = accounts.get(email)
    if not acc or not acc.get("session_token"):
        return jsonify({"ok": False, "error": "Account not found or no session token"}), 404

    cfg = _load_config()
    cfg.setdefault("vmos", {})["session_token"] = acc["session_token"]
    _save_config(cfg)
    acc["last_used"] = _now_iso()
    _user_save(username, "vmos_accounts", {**accounts, email: acc})
    sse_publish("vmos_updated", {"event": "account_switched", "email": email, "username": username})
    return jsonify({"ok": True, "email": email, "message": "Session token updated in config"})


# ══════════════════════════════════════════════════════════════════════════
#  API: Freecash Accounts Management — per-user
# ══════════════════════════════════════════════════════════════════════════
FREECASH_ACCOUNTS_PATH = STORE_DIR / "freecash_accounts.json"

def _load_freecash_accounts() -> dict:
    if FREECASH_ACCOUNTS_PATH.exists():
        try:
            return json.loads(FREECASH_ACCOUNTS_PATH.read_text())
        except Exception:
            pass
    return {}

def _save_freecash_accounts(data: dict):
    FREECASH_ACCOUNTS_PATH.parent.mkdir(parents=True, exist_ok=True)
    FREECASH_ACCOUNTS_PATH.write_text(json.dumps(data, indent=2))


@app.get("/api/freecash/accounts")
@login_required
def api_freecash_accounts():
    """List Freecash accounts — user-specific."""
    user = _get_current_user()
    username = user["username"]
    accounts = _user_load(username, "freecash_accounts")
    return jsonify({"accounts": accounts, "count": len(accounts)})


@app.post("/api/freecash/accounts")
@login_required
def api_freecash_create_account():
    """Create a new Freecash account (background)."""
    body = request.get_json(silent=True) or {}
    email_prefix = body.get("email_prefix", "").strip() or None
    headless = body.get("headless", True)
    user = _get_current_user()
    username = user["username"]

    cmd = [sys.executable, str(BASE_DIR / "freecash_account_creator.py"),
           "--count", "1", "--json", "--username", username]
    if not headless:
        cmd.append("--no-headless")
    if email_prefix:
        cmd.extend(["--email-prefix", email_prefix])

    import subprocess as sp
    try:
        sp.Popen(cmd, stdout=sp.DEVNULL, stderr=sp.DEVNULL, start_new_session=True)
        sse_publish("freecash_updated", {"event": "account_creating", "username": username})
        return jsonify({"ok": True, "message": "Freecash account creation started in background."})
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500


@app.delete("/api/freecash/accounts/<email>")
@login_required
def api_freecash_delete_account(email: str):
    """Delete a Freecash account from the user's store."""
    user = _get_current_user()
    username = user["username"]
    accounts = _user_load(username, "freecash_accounts")
    if email in accounts:
        del accounts[email]
        _user_save(username, "freecash_accounts", accounts)
        return jsonify({"ok": True, "deleted": email})
    return jsonify({"ok": False, "error": "Account not found"}), 404


# ══════════════════════════════════════════════════════════════════════════
#  SSE Stream (real-time updates)
# ══════════════════════════════════════════════════════════════════════════
@app.get("/api/stream")
def api_stream():
    # SSE uses cookies from the browser — check auth via session cookie or api_key query param
    user = _get_current_user()
    if not user:
        return jsonify({"error": "unauthorized"}), 401

    q: Queue = Queue()
    sse_subscribers.append(q)
    def generate():
        yield f"event: connected\ndata: {json.dumps({'time': _now_iso()})}\n\n"
        while True:
            try:
                msg = q.get(timeout=30)
                yield msg
            except Exception:
                yield f"event: heartbeat\ndata: {json.dumps({'time': _now_iso()})}\n\n"
    return Response(generate(), mimetype="text/event-stream",
                    headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ══════════════════════════════════════════════════════════════════════════
#  API: Hermes Gateway — native integration (start/stop/status/platforms)
# ══════════════════════════════════════════════════════════════════════════

HERMES_BIN = "hermes"

def _run_hermes(args: list[str], timeout: int = 15) -> dict:
    """Run a hermes CLI command and return parsed result."""
    try:
        result = subprocess.run(
            [HERMES_BIN] + args,
            capture_output=True, text=True, timeout=timeout
        )
        return {
            "ok": result.returncode == 0,
            "stdout": result.stdout.strip()[-3000:],
            "stderr": result.stderr.strip()[-1000:],
            "exit_code": result.returncode,
        }
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "Command timed out", "stdout": "", "stderr": ""}
    except FileNotFoundError:
        return {"ok": False, "error": "hermes CLI not found on PATH", "stdout": "", "stderr": ""}
    except Exception as e:
        return {"ok": False, "error": str(e), "stdout": "", "stderr": ""}


def _parse_gateway_status(raw: str) -> dict:
    """Parse `hermes gateway status` output into structured data."""
    status = {
        "running": False,
        "service": "unknown",
        "uptime": "",
        "platforms": {},
        "raw": raw,
    }
    if "Active: active (running)" in raw:
        status["running"] = True
    elif "Active: inactive" in raw:
        status["running"] = False

    # Extract service name
    if "hermes-gateway.service" in raw:
        status["service"] = "systemd"

    # Parse platform connection status from raw output
    platform_section = False
    for line in raw.split("\n"):
        line = line.strip()
        if "Platform" in line and "Status" in line:
            platform_section = True
            continue
        if platform_section and line:
            parts = line.split()
            if len(parts) >= 2:
                name = parts[0].rstrip(":").lower()
                connected = "connected" in line.lower() or "active" in line.lower()
                status["platforms"][name] = {
                    "connected": connected,
                    "detail": line,
                }

    # Try `hermes gateway status --json` if available
    return status


def _parse_gateway_platforms(raw: str) -> dict:
    """Parse gateway platform listing into structured data."""
    platforms = {}
    for line in raw.split("\n"):
        line = line.strip()
        if not line or line.startswith("─") or line.startswith("┌") or line.startswith("└"):
            continue
        # Try to parse key: value pairs
        if ":" in line:
            key, _, val = line.partition(":")
            platforms[key.strip().lower()] = val.strip()
    return platforms


@app.get("/api/gateway/hermes/status")
@login_required
def api_hermes_gateway_status():
    """Get Hermes gateway status — running state, platforms, uptime."""
    result = _run_hermes(["gateway", "status"], timeout=10)
    status = _parse_gateway_status(result.get("stdout", ""))

    # Also check if gateway process is alive via pgrep
    try:
        pgrep = subprocess.run(
            ["pgrep", "-f", "hermes.*gateway.*run"],
            capture_output=True, text=True, timeout=3
        )
        pids = [int(p) for p in pgrep.stdout.strip().split("\n") if p]
        status["pids"] = pids
        if pids and not status["running"]:
            status["running"] = True
            status["note"] = "Process alive but systemd reports inactive"
    except Exception:
        status["pids"] = []

    # Check notification bridge status
    notify_dir = Path.home() / ".hermes" / "notifications"
    if notify_dir.exists():
        pending = len(list(notify_dir.glob("*.json")))
        sent_dir = notify_dir / "sent"
        sent = len(list(sent_dir.glob("*.json"))) if sent_dir.exists() else 0
        status["notifications"] = {"pending": pending, "sent_total": sent}
        status["bridge_active"] = True

    # Also verify API server is reachable
    try:
        req = Request("http://127.0.0.1:8642/health")
        resp = urlopen(req, timeout=3)
        health = json.loads(resp.read())
        status["api_server"] = {"reachable": True, "health": health}
    except Exception:
        status["api_server"] = {"reachable": False}

    # Try to get enriched platform info
    plat_result = _run_hermes(["gateway", "status", "--verbose"], timeout=10)
    if plat_result.get("ok"):
        status["verbose_output"] = plat_result["stdout"][:2000]

    return jsonify(status)


@app.post("/api/gateway/hermes/start")
@login_required
def api_hermes_gateway_start():
    """Start the Hermes gateway service."""
    result = _run_hermes(["gateway", "start"], timeout=30)
    if not result["ok"]:
        # Fallback: try direct systemctl
        try:
            sys_result = subprocess.run(
                ["systemctl", "--user", "start", "hermes-gateway"],
                capture_output=True, text=True, timeout=15
            )
            result["ok"] = sys_result.returncode == 0
            result["stdout"] = (result["stdout"] + "\n" + sys_result.stdout).strip()
            result["stderr"] = (result["stderr"] + "\n" + sys_result.stderr).strip()
        except Exception:
            pass

    sse_publish("gateway_hermes", {"action": "start", "ok": result["ok"]})
    return jsonify(result)


@app.post("/api/gateway/hermes/stop")
@login_required
def api_hermes_gateway_stop():
    """Stop the Hermes gateway service."""
    result = _run_hermes(["gateway", "stop"], timeout=30)
    sse_publish("gateway_hermes", {"action": "stop", "ok": result["ok"]})
    return jsonify(result)


@app.post("/api/gateway/hermes/restart")
@login_required
def api_hermes_gateway_restart():
    """Restart the Hermes gateway service."""
    result = _run_hermes(["gateway", "restart"], timeout=45)
    sse_publish("gateway_hermes", {"action": "restart", "ok": result["ok"]})
    return jsonify(result)


@app.get("/api/gateway/hermes/platforms")
@login_required
def api_hermes_gateway_platforms():
    """List configured gateway platforms and their connection status."""
    platforms = {}

    # Read platform configs from hermes config (top-level 'platforms' key)
    try:
        hermes_config_path = Path.home() / ".hermes" / "config.yaml"
        if hermes_config_path.exists():
            import yaml
            with open(hermes_config_path) as f:
                cfg = yaml.safe_load(f) or {}
            for plat_name, plat_cfg in cfg.get("platforms", {}).items():
                platforms[plat_name] = {
                    "enabled": plat_cfg.get("enabled", True),
                    "connected": False,
                    "config_keys": list(plat_cfg.keys()) if isinstance(plat_cfg, dict) else [],
                }
    except Exception:
        pass

    # Check gateway state file for actual connection status
    try:
        state_path = Path.home() / ".hermes" / "gateway_state.json"
        if state_path.exists():
            state = json.loads(state_path.read_text())
            for plat_name, plat_state in state.get("platforms", {}).items():
                if plat_name in platforms:
                    platforms[plat_name]["connected"] = plat_state.get("state") == "connected"
                else:
                    platforms[plat_name] = {
                        "enabled": True,
                        "connected": plat_state.get("state") == "connected",
                        "state": plat_state.get("state", "unknown"),
                    }
    except Exception:
        pass

    # Also check gateway logs for recent platform connects
    try:
        log_path = Path.home() / ".hermes" / "logs" / "gateway.log"
        if log_path.exists():
            log_text = log_path.read_text()
            for plat_name in list(platforms.keys()):
                if f"✓ {plat_name} connected" in log_text:
                    platforms[plat_name]["connected"] = True
    except Exception:
        pass

    # Check if gateway is running
    running = False
    try:
        result = subprocess.run(["pgrep", "-f", "hermes.*gateway.*run"], capture_output=True, text=True, timeout=3)
        running = bool(result.stdout.strip())
    except Exception:
        pass

    return jsonify({
        "platforms": platforms,
        "running": running,
        "service": "systemd",
    })


@app.post("/api/gateway/hermes/notify")
@login_required
def api_hermes_gateway_notify():
    """Send a notification through the Hermes gateway to configured platforms.
    Body: {"message": "...", "platforms": ["telegram", ...], "priority": "normal"}
    If no platforms specified, sends to all connected platforms.
    """
    body = request.get_json(silent=True) or {}
    message = body.get("message", "").strip()
    platforms_filter = body.get("platforms", [])
    priority = body.get("priority", "normal")

    if not message:
        return jsonify({"error": "message required"}), 400

    # Write notification to a file that the gateway can pick up
    notify_dir = Path.home() / ".hermes" / "notifications"
    notify_dir.mkdir(parents=True, exist_ok=True)

    notify_id = uuid.uuid4().hex[:12]
    notify_file = notify_dir / f"dashboard_{notify_id}.json"
    notify_data = {
        "id": notify_id,
        "source": "freecash_dashboard",
        "message": message[:2000],
        "platforms": platforms_filter if platforms_filter else None,
        "priority": priority,
        "timestamp": _now_iso(),
    }
    notify_file.write_text(json.dumps(notify_data, indent=2))

    # Also send as SSE event so connected browsers see it
    sse_publish("gateway_notification", {
        "id": notify_id,
        "message": message[:200],
        "platforms": platforms_filter,
    })

    return jsonify({
        "ok": True,
        "id": notify_id,
        "message": "Notification queued for delivery",
        "file": str(notify_file),
    })


@app.get("/api/gateway/hermes/notifications")
@login_required
def api_hermes_gateway_notifications():
    """List recent notifications from the notification directory."""
    notify_dir = Path.home() / ".hermes" / "notifications"
    if not notify_dir.exists():
        return jsonify({"notifications": [], "enabled": _GATEWAY_NOTIFY_ENABLED})

    notifs = []
    for f in sorted(notify_dir.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)[:20]:
        try:
            notifs.append(json.loads(f.read_text()))
        except Exception:
            pass
    return jsonify({
        "notifications": notifs,
        "enabled": _GATEWAY_NOTIFY_ENABLED,
        "count": len(notifs),
    })


@app.post("/api/gateway/hermes/notifications/toggle")
@login_required
def api_hermes_gateway_toggle():
    """Toggle auto-notifications on/off."""
    global _GATEWAY_NOTIFY_ENABLED
    _GATEWAY_NOTIFY_ENABLED = not _GATEWAY_NOTIFY_ENABLED
    sse_publish("gateway_hermes", {
        "action": "toggle_notifications",
        "enabled": _GATEWAY_NOTIFY_ENABLED,
    })
    return jsonify({
        "ok": True,
        "auto_notify_enabled": _GATEWAY_NOTIFY_ENABLED,
    })


@app.get("/api/gateway/hermes/messages")
@login_required
def api_hermes_gateway_messages():
    """Return recent gateway messages (inbound/outbound) from the log."""
    import re
    messages = []
    try:
        log_path = Path.home() / ".hermes" / "logs" / "gateway.log"
        if not log_path.exists():
            return jsonify({"messages": [], "note": "no gateway log yet"})

        # Read last 100KB of log
        with open(log_path) as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - 100_000))
            raw = f.read()

        # Parse inbound messages
        inbound_re = re.compile(
            r'(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}).*inbound message: platform=(\S+) user=(.+) chat=(\S+) msg=\'(.+?)\'(?:\s*$)',
            re.MULTILINE
        )
        for m in inbound_re.finditer(raw):
            messages.append({
                "time": m.group(1),
                "platform": m.group(2),
                "user": m.group(3),
                "chat": m.group(4),
                "direction": "in",
                "text": m.group(5)[:500],
            })

        # Parse response ready
        resp_re = re.compile(
            r'(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}).*response ready: platform=(\S+) chat=(\S+) time=[\d.]+s api_calls=(\d+) response=(\d+) chars'
        )
        for m in resp_re.finditer(raw):
            messages.append({
                "time": m.group(1),
                "platform": m.group(2),
                "chat": m.group(3),
                "direction": "out",
                "text": f"[response: {m.group(5)} chars, {m.group(4)} api calls]",
            })

        # Sort by time, most recent first, limit to 50
        messages.sort(key=lambda x: x["time"], reverse=True)
        messages = messages[:50]

    except Exception as e:
        return jsonify({"messages": [], "error": str(e)})

    return jsonify({"messages": messages, "count": len(messages)})


# ══════════════════════════════════════════════════════════════════════════
#  API: Agent Reporting (generic endpoint for agents to report status)
# ══════════════════════════════════════════════════════════════════════════

@app.post("/api/report")
@login_required
def api_report():
    """Generic endpoint for agents to self-report status updates."""
    body = request.get_json(silent=True) or {}
    agent_name = body.get("agent", "unknown")
    event = body.get("event", "update")
    device = body.get("device", "")

    # Log the report
    log_entry = {
        "agent": agent_name,
        "event": event,
        "device": device,
        "data": {k: v for k, v in body.items() if k not in ("agent", "event", "device")},
        "timestamp": _now_iso(),
    }

    reports_path = STORE_DIR / "agent_reports.jsonl"
    reports_path.parent.mkdir(parents=True, exist_ok=True)
    with open(reports_path, "a") as f:
        f.write(json.dumps(log_entry) + "\n")

    # Gateway notification for important events
    if event in ("scan_complete", "started", "completed", "error"):
        _gateway_notify(
            f"📊 {agent_name}: {event} on {device}",
            f"agent_{event}"
        )

    sse_publish("agent_report", log_entry)
    return jsonify({"status": "ok", "logged": log_entry})


# ══════════════════════════════════════════════════════════════════════════
#  API: Freecash Agent (offer discovery & task fetching)
# ══════════════════════════════════════════════════════════════════════════

@app.get("/api/freecash/status")
@login_required
def api_freecash_status():
    """Get Freecash agent status and latest offer data."""
    status = {
        "agent": "freecash",
        "offers_file": str(BASE_DIR / "store" / "freecash_offers.json"),
        "live_file": str(BASE_DIR / "store" / "freecash_live.json"),
    }
    # Load live state
    live_path = BASE_DIR / "store" / "freecash_live.json"
    if live_path.exists():
        try:
            status["live"] = json.loads(live_path.read_text())
        except Exception:
            status["live"] = {"error": "parse failed"}
    # Load known offers
    offers_path = BASE_DIR / "store" / "freecash_offers.json"
    if offers_path.exists():
        try:
            offers = json.loads(offers_path.read_text())
            status["offer_count"] = len(offers)
            status["offers"] = offers
        except Exception:
            status["offers"] = {"error": "parse failed"}
    return jsonify(status)


@app.post("/api/freecash/scan")
@login_required
def api_freecash_scan():
    """Trigger a Freecash offer scan on the VMOS device."""
    import threading
    device = request.args.get("device", "localhost:9326")

    def _scan():
        try:
            from freecash_agent import FreecashAgent
            agent = FreecashAgent(device_id=device)
            result = agent.full_scan()
            _gateway_notify(
                f"📱 Freecash scan complete on {device} — "
                f"{len(result.get('earn', {}).get('screenshots', []))} screenshots",
                "freecash_scan"
            )
        except Exception as e:
            _gateway_notify(f"❌ Freecash scan failed: {e}", "freecash_error")

    t = threading.Thread(target=_scan, daemon=True)
    t.start()
    return jsonify({"status": "scan_started", "device": device})


@app.post("/api/freecash/register")
@login_required
def api_freecash_register():
    """Register a new Freecash account via web automation."""
    body = request.get_json(silent=True) or {}
    import threading

    def _register():
        try:
            from freecash_agent import register_account_via_web
            use_sms = body.get("use_sms", False)
            result = register_account_via_web(headless=True, use_grizzlysms=use_sms)
            if result.get("success"):
                _gateway_notify(
                    f"✅ New Freecash account: {result.get('email', 'unknown')}",
                    "freecash_account"
                )
                # Also save as agent
                username = _get_current_username()
                agents = _user_store(username, "agents")
                agent_id = f"freecash_{result.get('email', '').split('@')[0]}"
                agents.setdefault("agents", {})[agent_id] = {
                    "id": agent_id,
                    "name": f"Freecash: {result.get('email', '')}",
                    "type": "freecash",
                    "status": "active",
                    "email": result.get("email", ""),
                    "created_at": _now_iso(),
                }
                _user_store_save(username, "agents", agents)
            else:
                _gateway_notify(
                    f"❌ Freecash registration failed: {result.get('error', 'unknown')}",
                    "freecash_error"
                )
        except Exception as e:
            _gateway_notify(f"❌ Freecash registration error: {e}", "freecash_error")

    t = threading.Thread(target=_register, daemon=True)
    t.start()
    return jsonify({"status": "registration_started"})


# ══════════════════════════════════════════════════════════════════════════
#  API: GrizzlySMS (SMS verification for account creation)
# ══════════════════════════════════════════════════════════════════════════

@app.get("/api/grizzlysms/balance")
@login_required
def api_grizzlysms_balance():
    """Get GrizzlySMS account balance."""
    try:
        from grizzlysms import GrizzlySMS
        gs = GrizzlySMS()
        return jsonify(gs.get_balance())
    except Exception as e:
        return jsonify({"success": False, "error": str(e)})


@app.post("/api/grizzlysms/number")
@login_required
def api_grizzlysms_get_number():
    """Rent a virtual number for SMS verification."""
    body = request.get_json(silent=True) or {}
    service = body.get("service", "ot")
    country = body.get("country") or None
    max_price = body.get("max_price") or None

    try:
        from grizzlysms import GrizzlySMS
        gs = GrizzlySMS()
        result = gs.get_number(service=service, country=country, max_price=max_price)
        return jsonify(result)
    except Exception as e:
        return jsonify({"success": False, "error": str(e)})


@app.get("/api/grizzlysms/status/<int:activation_id>")
@login_required
def api_grizzlysms_status(activation_id: int):
    """Check activation status / get SMS code."""
    try:
        from grizzlysms import GrizzlySMS
        gs = GrizzlySMS()
        return jsonify(gs.get_status(activation_id))
    except Exception as e:
        return jsonify({"success": False, "error": str(e)})


@app.post("/api/grizzlysms/rent-and-wait")
@login_required
def api_grizzlysms_rent_and_wait():
    """Rent a number and wait for SMS code (synchronous, returns when code arrives)."""
    body = request.get_json(silent=True) or {}
    service = body.get("service", "ot")
    country = body.get("country") or None
    max_price = body.get("max_price") or None
    timeout = body.get("timeout", 120)

    try:
        from grizzlysms import GrizzlySMS
        gs = GrizzlySMS()
        result = gs.rent_and_wait(
            service=service, country=country,
            max_price=max_price, timeout=timeout,
        )
        return jsonify(result)
    except Exception as e:
        return jsonify({"success": False, "error": str(e)})


@app.post("/api/grizzlysms/cancel/<int:activation_id>")
@login_required
def api_grizzlysms_cancel(activation_id: int):
    """Cancel an activation (refunds if within 20 min)."""
    try:
        from grizzlysms import GrizzlySMS
        gs = GrizzlySMS()
        return jsonify(gs.cancel_activation(activation_id))
    except Exception as e:
        return jsonify({"success": False, "error": str(e)})


# ══════════════════════════════════════════════════════════════════════════
#  API: Swarm Schedules — Account → Device → Cron schedule mapping
# ══════════════════════════════════════════════════════════════════════════

@app.get("/api/swarm/schedules")
@login_required
def api_swarm_schedules():
    """Return accounts, their devices, and active cron job schedules."""
    username = _get_current_username()
    
    # Load accounts
    accounts_data = _user_store(username, "accounts")
    accounts = accounts_data.get("accounts", {})
    
    # Load cron jobs from Hermes state
    import subprocess, re
    cron_jobs = []
    try:
        state_file = Path.home() / ".hermes" / "cron" / "jobs.json"
        if state_file.exists():
            cron_data = json.loads(state_file.read_text())
            cron_jobs = cron_data.get("jobs", [])
    except Exception:
        pass
    
    # Map devices to accounts and their schedules
    result = {"accounts": {}, "devices": {}, "orphan_cron": []}
    
    # Build device → account mapping from accounts
    device_accounts = {}  # device_serial → account info
    for acc_id, acc in accounts.items():
        device = acc.get("device_id") or acc.get("device", "")
        if device:
            device_accounts[device] = {
                "account_id": acc_id,
                "account_name": acc.get("name", acc_id),
                "device_model": acc.get("model", device),
                "status": acc.get("status", "active"),
            }
    
    # Add known devices not in accounts
    known_devices = ["cb39e2e9", "RF8M705VHEL", "localhost:9326"]
    for dev in known_devices:
        if dev not in device_accounts:
            device_accounts[dev] = {
                "account_id": None,
                "account_name": f"Device {dev[:8]}",
                "device_model": dev,
                "status": "unknown",
            }
    
    # Group cron jobs by related device/game
    game_keywords = {
        "disney": {"game": "Disney Solitaire", "emoji": "🃏"},
        "ds[-_]": {"game": "Disney Solitaire", "emoji": "🃏"},
        "solitaire": {"game": "Disney Solitaire", "emoji": "🃏"},
        "dice": {"game": "Dice Dreams", "emoji": "🎲"},
        "big.?farm": {"game": "Big Farm", "emoji": "🌾"},
        "sicodice": {"game": "Sicodice", "emoji": "🎰"},
        "bitvest": {"game": "Bitvest", "emoji": "💎"},
        "bus.?craze": {"game": "Bus Craze", "emoji": "🚌"},
        "freecash": {"game": "Freecash Scout", "emoji": "🔍"},
        "dashboard": {"game": "Dashboard", "emoji": "📊"},
        "vmos": {"game": "VMOS Tunnel", "emoji": "☁"},
        "gateway": {"game": "Gateway", "emoji": "📡"},
        "swarm": {"game": "Swarm Worker", "emoji": "⚡"},
        "milestone": {"game": "Milestones", "emoji": "📋"},
    }
    
    for job in cron_jobs:
        if not job.get("enabled"):
            continue
        name = (job.get("name") or "").lower()
        prompt = (job.get("prompt_preview") or "").lower()
        raw_schedule = job.get("schedule", "?")
        if isinstance(raw_schedule, dict):
            schedule = raw_schedule.get("display", raw_schedule.get("kind", "?"))
        else:
            schedule = str(raw_schedule)
        
        # Detect game
        detected_game = None
        detected_emoji = "⏰"
        for keyword, info in game_keywords.items():
            if re.search(keyword, name + prompt):
                detected_game = info["game"]
                detected_emoji = info["emoji"]
                break
        if not detected_game:
            detected_game = name[:30] or "Unknown"
        
        # Detect device
        detected_device = None
        for dev in known_devices:
            if dev.lower() in (name + prompt):
                detected_device = dev
                break
        
        job_info = {
            "job_id": job.get("job_id", ""),
            "name": job.get("name", "?"),
            "game": detected_game,
            "emoji": detected_emoji,
            "schedule": schedule,
            "device": detected_device or "any",
            "last_status": job.get("last_status", "?"),
            "last_run": job.get("last_run_at"),
            "next_run": job.get("next_run_at"),
        }
        
        # Attach to account/device
        if detected_device and detected_device in device_accounts:
            acc = device_accounts[detected_device]
            acc_key = acc["account_id"] or detected_device
            result["accounts"].setdefault(acc_key, {
                **acc,
                "devices": {},
            })
            result["accounts"][acc_key]["devices"].setdefault(detected_device, {
                "serial": detected_device,
                "model": acc.get("device_model", detected_device),
                "schedules": [],
            })
            result["accounts"][acc_key]["devices"][detected_device]["schedules"].append(job_info)
        else:
            result["orphan_cron"].append(job_info)
    
    # Fill in devices without schedules
    for dev, info in device_accounts.items():
        if info["account_id"] or dev in known_devices:
            acc_key = info["account_id"] or dev
            result["accounts"].setdefault(acc_key, {
                **info,
                "devices": {},
            })
            result["accounts"][acc_key]["devices"].setdefault(dev, {
                "serial": dev,
                "model": info.get("device_model", dev),
                "schedules": [],
            })
    
    # Add active swarm actions
    actions_data = _load_actions()
    for a in actions_data.get("actions", []):
        if a.get("status") in ("pending", "running", "dispatched"):
            dev = a.get("device", "")
            game = a.get("game", "?")
            for acc_key, acc in result["accounts"].items():
                if dev in acc.get("devices", {}):
                    acc["devices"][dev].setdefault("swarm_actions", []).append({
                        "id": a.get("id"),
                        "game": game,
                        "prompt": (a.get("prompt", "") or "")[:60],
                        "status": a.get("status"),
                    })
    
    return jsonify(result)


# ══════════════════════════════════════════════════════════════════════════
#  Bus Craze Progress Endpoint
# ══════════════════════════════════════════════════════════════════════════

@app.get("/api/bus-craze/progress")
@login_required
def api_bus_craze_progress():
    """Return Bus Craze game progress — levels, coins, history."""
    # Read from store/game_progress.json if exists, else return defaults
    progress_file = Path(STORE_DIR) / "game_progress.json"
    default = {
        "current_level": 23,
        "coins": 4322,
        "target_level": 125,
        "est_time_remaining": "~8h 30m",
        "level_history": [
            {
                "level": 22,
                "links": 200,
                "time": "~15 min",
                "coins_earned": "+30",
                "difficulty": "Hard",
                "notes": "Chain: Blue→Red→Yellow→Pink. 5 mystery vehicles. Sort used 1x.",
                "layout": "PARKING: 6 free. QUEUE: Orange|Blue|Yellow|Red|Pink|Green.\nGRID (15 vehicles):\n  Top: [Grey?] [Blue?] [Grey?] [Yellow10] [Grey?]\n  Top-R: [Pink10] [Red10] [Grey?]\n  Mid-L: [Blue10] [Yellow10]\n  Mid: [Green10] [Grey?]\n  Mid-R: [Orange4] [Yellow6]\n  Bot-L: [Red4] [Blue4]\n  Bot-R: [Green10] [Red4]"
            },
            {
                "level": 21,
                "links": 160,
                "time": "--",
                "coins_earned": "--",
                "difficulty": "Medium",
                "notes": "--",
                "layout": "No layout data."
            }
        ]
    }
    
    if progress_file.exists():
        saved = json.loads(progress_file.read_text())
        if isinstance(saved, dict):
            # Merge saved with defaults for any missing fields
            for key in default:
                if key not in saved:
                    saved[key] = default[key]
            return jsonify(saved)
    
    return jsonify(default)


# ── Register blueprints ─────────────────────────────────────────────────
try:
    from blueprints.analytics import analytics_bp
    app.register_blueprint(analytics_bp)
except Exception as _bp_err:
    print(f"Warning: analytics blueprint not loaded: {_bp_err}")

try:
    from blueprints.mining import mining_bp
    app.register_blueprint(mining_bp)
except Exception as _bp_err:
    print(f"Warning: mining blueprint not loaded: {_bp_err}")

try:
    from blueprints.automation import automation_bp
    app.register_blueprint(automation_bp)
except Exception as _bp_err:
    print(f"Warning: automation blueprint not loaded: {_bp_err}")


import time as _time_module

_supervisor_started = False


def _automation_supervisor_loop() -> None:
    if os.environ.get("AGENT_SUPERVISOR_ENABLED", "true").strip().lower() not in ("1", "true", "yes", "on"):
        return
    try:
        interval = max(10, int(os.environ.get("AGENT_SUPERVISOR_INTERVAL", "20")))
    except ValueError:
        interval = 20
    while True:
        try:
            from services.automation_engine import supervisor_tick
            supervisor_tick()
        except Exception:
            pass
        _time_module.sleep(interval)


def _ensure_automation_supervisor() -> None:
    global _supervisor_started
    if _supervisor_started:
        return
    _supervisor_started = True
    t = threading.Thread(target=_automation_supervisor_loop, daemon=True, name="automation-supervisor")
    t.start()


_ensure_automation_supervisor()


# ZETA Agent Manager initialization
if ZetaAgentManager:
    zeta_manager = ZetaAgentManager(STORE_DIR)
else:
    zeta_manager = None


# ══════════════════════════════════════════════════════════════════════════
#  API: ZETA Agents (MOSS-ZETA inspired Android game automation)
# ═════════════════════════════════════════════════════════════════════════

@app.get("/api/zeta/agents")
@login_required
def api_zeta_agents():
    """List all ZETA agents."""
    if not zeta_manager:
        return jsonify({"error": "ZETA agent module not available"}), 503
    return jsonify({"agents": zeta_manager.list_agents()})


@app.post("/api/zeta/agents")
@login_required
def api_zeta_agent_create():
    """Create a new ZETA agent."""
    if not zeta_manager:
        return jsonify({"error": "ZETA agent module not available"}), 503
    body = request.get_json(silent=True) or {}
    task_name = body.get("task_name", "").strip()
    device_serial = body.get("device_serial", "").strip()
    game_package = body.get("game_package", "").strip()
    objective = body.get("objective", "").strip()
    policy_api_url = body.get("policy_api_url", "").strip()
    policy_model = body.get("policy_model", "").strip()
    brain_api_url = body.get("brain_api_url", "").strip()
    brain_model = body.get("brain_model", "").strip()
    cadence_ms = int(body.get("cadence_ms", 200))
    brain_interval_ms = int(body.get("brain_interval_ms", 10000))
    max_duration_ms = int(body.get("max_duration_ms", 2400000))

    if not task_name or not device_serial or not game_package or not objective:
        return jsonify({"error": "task_name, device_serial, game_package, and objective required"}), 400

    # Load OpenRouter config for defaults
    try:
        cfg = json.loads(CONFIG_PATH.read_text()) if CONFIG_PATH.exists() else {}
    except Exception:
        cfg = {}
    or_cfg = cfg.get("openrouter", {})

    # Auto-fill from config if not provided
    if not policy_api_url:
        policy_api_url = or_cfg.get("policy_api_url", "https://openrouter.ai/api/v1")
    if not brain_api_url:
        brain_api_url = or_cfg.get("brain_api_url", "https://openrouter.ai/api/v1")
    if not policy_model:
        policy_model = or_cfg.get("policy_model", "nvidia/nemotron-3.5-lightning:free")
    if not brain_model:
        brain_model = or_cfg.get("brain_model", "nvidia/nemotron-3-ultra-550b-a55b:free")
    if not body.get("vision_model"):
        vision_model = or_cfg.get("vision_model", "nvidia/nemotron-3.5-super-vl:free")
    else:
        vision_model = body.get("vision_model", "").strip()
    
    # Get OpenRouter API key from config or env
    api_key = or_cfg.get("api_key", "") or os.environ.get("OPENROUTER_API_KEY", "")

    if not policy_api_url or not brain_api_url:
        return jsonify({"error": "policy_api_url and brain_api_url required"}), 400

    agent = zeta_manager.create_agent(
        task_name=task_name,
        device_serial=device_serial,
        game_package=game_package,
        objective=objective,
        policy_api_url=policy_api_url,
        policy_model=policy_model,
        brain_api_url=brain_api_url,
        brain_model=brain_model,
        cadence_ms=cadence_ms,
        brain_interval_ms=brain_interval_ms,
        max_duration_ms=max_duration_ms,
        api_key=api_key,
        vision_model=vision_model
    )
    return jsonify(agent.get_status()), 201


@app.get("/api/zeta/agents/<task_id>")
@login_required
def api_zeta_agent(task_id: str):
    """Get ZETA agent status."""
    if not zeta_manager:
        return jsonify({"error": "ZETA agent module not available"}), 503
    agent = zeta_manager.get_agent(task_id)
    if not agent:
        return jsonify({"error": "not found"}), 404
    return jsonify(agent.get_status())


@app.patch("/api/zeta/agents/<task_id>")
@login_required
def api_zeta_agent_update(task_id: str):
    """Update ZETA agent configuration (settings adjustable after deployment)."""
    if not zeta_manager:
        return jsonify({"error": "ZETA agent module not available"}), 503
    agent = zeta_manager.get_agent(task_id)
    if not agent:
        return jsonify({"error": "not found"}), 404

    # Only allow updates when agent is not running
    if AgentStatus and agent.state.status == AgentStatus.RUNNING:
        return jsonify({"error": "Cannot update running agent. Stop it first."}), 400

    body = request.get_json(silent=True) or {}
    allowed_fields = [
        "task_name", "device_serial", "game_package", "objective",
        "policy_api_url", "policy_model", "brain_api_url", "brain_model",
        "vision_model",
        "cadence_ms", "brain_interval_ms", "max_duration_ms"
    ]
    updates = {k: v for k, v in body.items() if k in allowed_fields}

    if not updates:
        return jsonify({"error": "No valid fields to update"}), 400

    ok = zeta_manager.update_agent(task_id, updates)
    if not ok:
        return jsonify({"error": "Failed to update agent"}), 500

    return jsonify({"ok": True, "status": agent.get_status()})


@app.post("/api/zeta/agents/<task_id>/start")
@login_required
def api_zeta_agent_start(task_id: str):
    """Start a ZETA agent."""
    if not zeta_manager:
        return jsonify({"error": "ZETA agent module not available"}), 503
    agent = zeta_manager.get_agent(task_id)
    if not agent:
        return jsonify({"error": "not found"}), 404
    ok = zeta_manager.start_agent(task_id)
    return jsonify({"ok": ok, "status": agent.get_status()})


@app.post("/api/zeta/agents/<task_id>/pause")
@login_required
def api_zeta_agent_pause(task_id: str):
    """Pause a ZETA agent."""
    if not zeta_manager:
        return jsonify({"error": "ZETA agent module not available"}), 503
    agent = zeta_manager.get_agent(task_id)
    if not agent:
        return jsonify({"error": "not found"}), 404
    ok = zeta_manager.pause_agent(task_id)
    return jsonify({"ok": ok, "status": agent.get_status()})


@app.post("/api/zeta/agents/<task_id>/resume")
@login_required
def api_zeta_agent_resume(task_id: str):
    """Resume a ZETA agent."""
    if not zeta_manager:
        return jsonify({"error": "ZETA agent module not available"}), 503
    agent = zeta_manager.get_agent(task_id)
    if not agent:
        return jsonify({"error": "not found"}), 404
    ok = zeta_manager.resume_agent(task_id)
    return jsonify({"ok": ok, "status": agent.get_status()})


@app.post("/api/zeta/agents/<task_id>/stop")
@login_required
def api_zeta_agent_stop(task_id: str):
    """Stop a ZETA agent."""
    if not zeta_manager:
        return jsonify({"error": "ZETA agent module not available"}), 503
    agent = zeta_manager.get_agent(task_id)
    if not agent:
        return jsonify({"error": "not found"}), 404
    ok = zeta_manager.stop_agent(task_id)
    return jsonify({"ok": ok})


@app.post("/api/zeta/agents/<task_id>/prompt")
@login_required
def api_zeta_agent_prompt(task_id: str):
    """Queue a one-shot operator directive for the agent's next Policy call."""
    if not zeta_manager:
        return jsonify({"error": "ZETA agent module not available"}), 503
    agent = zeta_manager.get_agent(task_id)
    if not agent:
        return jsonify({"error": "not found"}), 404
    body = request.get_json(silent=True) or {}
    prompt = (body.get("prompt") or "").strip()
    if not prompt:
        return jsonify({"error": "prompt required"}), 400
    queued = agent.add_directive(prompt)
    return jsonify({"ok": True, "queued": queued, "status": agent.get_status()})


@app.get("/api/zeta/agents/<task_id>/screenshot")
@login_required
def api_zeta_agent_screenshot(task_id: str):
    """Get latest screenshot from a ZETA agent (base64 encoded)."""
    if not zeta_manager:
        return jsonify({"error": "ZETA agent module not available"}), 503
    agent = zeta_manager.get_agent(task_id)
    if not agent:
        return jsonify({"error": "not found"}), 404
    status = agent.get_status()
    screenshot = status.get("last_screenshot")
    if not screenshot:
        return jsonify({"error": "no screenshot available"}), 404
    return jsonify({"screenshot": screenshot, "task_id": task_id})


# Main
if __name__ == "__main__":
    import argparse
    p = argparse.ArgumentParser(description="Freecash Control Center")
    p.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"))
    p.add_argument("--port", type=int, default=int(os.environ.get("PORT", "5050")))
    p.add_argument("--debug", action="store_true")
    args = p.parse_args()
    print(f"Freecash Control Center -> http://{args.host}:{args.port}")
    print("Auth: session cookie + X-API-Key header (query-string keys disabled)")
    print("Tip: set secrets via .env - never commit config.json with live credentials")
    app.run(host=args.host, port=args.port, debug=args.debug, threaded=True)
