"""Centralized configuration — env-first, config.json as non-secret fallback."""

from __future__ import annotations

import json
import os
import secrets
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
STORE_DIR = BASE_DIR / "store"
INSTANCE_DIR = BASE_DIR / "instance"
CONFIG_PATH = BASE_DIR / "config.json"

load_dotenv(BASE_DIR / ".env")


def _env_bool(name: str, default: bool = False) -> bool:
    val = os.environ.get(name)
    if val is None:
        return default
    return val.strip().lower() in {"1", "true", "yes", "on"}


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default


def _read_json_config() -> dict[str, Any]:
    if not CONFIG_PATH.exists():
        return {}
    try:
        return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    except Exception:
        return {}


@dataclass
class Settings:
    """Runtime settings. Secrets always come from environment when set."""

    base_dir: Path = BASE_DIR
    store_dir: Path = STORE_DIR
    instance_dir: Path = INSTANCE_DIR

    secret_key: str = ""
    api_key: str = ""
    host: str = "127.0.0.1"
    port: int = 5050
    debug: bool = False

    database_url: str = "sqlite:///./instance/freecash.db"
    json_store_fallback: bool = True
    migrate_json_on_startup: bool = False

    session_cookie_secure: bool = False
    session_cookie_samesite: str = "Lax"
    session_lifetime_hours: int = 8
    preferred_url_scheme: str = "http"

    allow_open_registration: bool = False
    min_password_length: int = 12
    login_max_attempts: int = 5
    login_lockout_minutes: int = 15
    csrf_enabled: bool = True

    expose_wallet_mnemonic: bool = False
    crypto_send_requires_admin: bool = True

    vmos_api_key: str = ""
    vmos_api_base: str = "https://api.vmoscloud.com/vcpcloud"
    vmos_username: str = ""
    vmos_password: str = ""
    vmos_session_token: str = ""
    twocaptcha_api_key: str = ""
    grizzlysms_api_key: str = ""
    electrum_wallet_password: str = ""
    electrum_bin: str = ""

    # Mining pool dashboards (optional — configure via .env)
    maxpool_api_url: str = ""
    maxpool_api_key: str = ""
    maxpool_wallet: str = ""
    abel_nakamoto_api_url: str = ""
    abel_nakamoto_api_key: str = ""
    abel_rpc_url: str = ""

    log_level: str = "INFO"
    title: str = "Freecash Control Center"

    # Non-secret nested config from config.json
    raw_config: dict[str, Any] = field(default_factory=dict)

    def ensure_dirs(self) -> None:
        self.store_dir.mkdir(parents=True, exist_ok=True)
        self.instance_dir.mkdir(parents=True, exist_ok=True)
        (self.store_dir / "users").mkdir(parents=True, exist_ok=True)


def load_settings() -> Settings:
    cfg = _read_json_config()
    dash = cfg.get("dashboard", {}) if isinstance(cfg, dict) else {}
    vmos = cfg.get("vmos", {}) if isinstance(cfg, dict) else {}

    secret = os.environ.get("SECRET_KEY") or cfg.get("secret_key") or ""
    if not secret or secret.startswith("SET_VIA_ENV"):
        secret = secrets.token_hex(32)

    api_key = os.environ.get("FREECASH_API_KEY") or cfg.get("api_key") or ""
    if not api_key or str(api_key).startswith("SET_VIA_ENV") or str(api_key).startswith("fc_change"):
        api_key = "fc_" + secrets.token_hex(16)

    electrum_default = str(Path.home() / "bin" / "electrum-ltc")

    settings = Settings(
        secret_key=secret,
        api_key=api_key,
        host=os.environ.get("HOST") or dash.get("host") or "127.0.0.1",
        port=_env_int("PORT", int(dash.get("port") or 5050)),
        debug=_env_bool("FLASK_DEBUG", False),
        database_url=os.environ.get("DATABASE_URL", "sqlite:///./instance/freecash.db"),
        json_store_fallback=_env_bool("JSON_STORE_FALLBACK", True),
        migrate_json_on_startup=_env_bool("MIGRATE_JSON_ON_STARTUP", False),
        session_cookie_secure=_env_bool("SESSION_COOKIE_SECURE", False),
        session_cookie_samesite=os.environ.get("SESSION_COOKIE_SAMESITE", "Lax"),
        session_lifetime_hours=_env_int("SESSION_LIFETIME_HOURS", 8),
        preferred_url_scheme=os.environ.get("PREFERRED_URL_SCHEME", "http"),
        allow_open_registration=_env_bool("ALLOW_OPEN_REGISTRATION", False),
        min_password_length=_env_int("MIN_PASSWORD_LENGTH", 12),
        login_max_attempts=_env_int("LOGIN_MAX_ATTEMPTS", 5),
        login_lockout_minutes=_env_int("LOGIN_LOCKOUT_MINUTES", 15),
        csrf_enabled=_env_bool("CSRF_ENABLED", True),
        expose_wallet_mnemonic=_env_bool("EXPOSE_WALLET_MNEMONIC", False),
        crypto_send_requires_admin=_env_bool("CRYPTO_SEND_REQUIRES_ADMIN", True),
        vmos_api_key=os.environ.get("VMOS_API_KEY") or vmos.get("api_key") or "",
        vmos_api_base=os.environ.get("VMOS_API_BASE") or vmos.get("api_base") or "https://api.vmoscloud.com/vcpcloud",
        vmos_username=os.environ.get("VMOS_USERNAME") or vmos.get("username") or "",
        vmos_password=os.environ.get("VMOS_PASSWORD") or vmos.get("password") or "",
        vmos_session_token=os.environ.get("VMOS_SESSION_TOKEN") or vmos.get("session_token") or "",
        twocaptcha_api_key=os.environ.get("TWOCAPTCHA_API_KEY") or (cfg.get("2captcha") or {}).get("api_key") or "",
        grizzlysms_api_key=os.environ.get("GRIZZLYSMS_API_KEY") or (cfg.get("grizzlysms") or {}).get("api_key") or "",
        electrum_wallet_password=os.environ.get("ELECTRUM_WALLET_PASSWORD", ""),
        electrum_bin=os.environ.get("ELECTRUM_BIN") or electrum_default,
        maxpool_api_url=os.environ.get("MAXPOOL_API_URL", ""),
        maxpool_api_key=os.environ.get("MAXPOOL_API_KEY", ""),
        maxpool_wallet=os.environ.get("MAXPOOL_WALLET", ""),
        abel_nakamoto_api_url=os.environ.get("ABEL_NAKAMOTO_API_URL", ""),
        abel_nakamoto_api_key=os.environ.get("ABEL_NAKAMOTO_API_KEY", ""),
        abel_rpc_url=os.environ.get("ABEL_RPC_URL", ""),
        log_level=os.environ.get("LOG_LEVEL", "INFO"),
        title=dash.get("title") or "Freecash Control Center",
        raw_config=cfg,
    )
    # Never treat placeholder strings as real secrets
    for attr in ("twocaptcha_api_key", "grizzlysms_api_key", "vmos_api_key"):
        val = getattr(settings, attr)
        if isinstance(val, str) and val.startswith("SET_VIA_ENV"):
            setattr(settings, attr, "")
    settings.ensure_dirs()
    return settings


# Module-level singleton used by app factory
settings = load_settings()


def public_config_view(cfg: dict[str, Any] | None = None) -> dict[str, Any]:
    """Return config safe for non-admin clients (no secrets)."""
    source = cfg if cfg is not None else settings.raw_config
    safe = {
        "dashboard": {
            "title": settings.title,
            "refresh_interval_seconds": (source.get("dashboard") or {}).get("refresh_interval_seconds", 10),
            "theme": (source.get("dashboard") or {}).get("theme", "system"),
        },
        "freecash": {
            "default_currency": (source.get("freecash") or {}).get("default_currency", "EUR"),
            "offer_types": (source.get("freecash") or {}).get("offer_types", []),
            "supported_skills": (source.get("freecash") or {}).get("supported_skills", []),
        },
        "notifications": source.get("notifications") or {},
        "vmos": {
            "api_base": settings.vmos_api_base,
            "screenshot_refresh_seconds": (source.get("vmos") or {}).get("screenshot_refresh_seconds", 5),
            "configured": bool(settings.vmos_api_key or settings.vmos_session_token),
        },
        "integrations": {
            "twocaptcha_configured": bool(settings.twocaptcha_api_key),
            "grizzlysms_configured": bool(settings.grizzlysms_api_key),
            "electrum_configured": bool(settings.electrum_bin),
            "maxpool_configured": bool(settings.maxpool_api_url),
            "abel_nakamoto_configured": bool(settings.abel_nakamoto_api_url or settings.abel_rpc_url),
        },
    }
    return safe


def admin_config_view() -> dict[str, Any]:
    """Admin-only config with secret values redacted to presence flags + last4."""
    view = public_config_view()
    view["secrets"] = {
        "api_key_set": bool(settings.api_key),
        "api_key_hint": (settings.api_key[-4:] if settings.api_key else ""),
        "vmos_api_key_set": bool(settings.vmos_api_key),
        "vmos_session_set": bool(settings.vmos_session_token),
        "vmos_username": settings.vmos_username,
        "twocaptcha_set": bool(settings.twocaptcha_api_key),
        "grizzlysms_set": bool(settings.grizzlysms_api_key),
    }
    return view
