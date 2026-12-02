"""Migrate existing JSON store users/accounts/agents/wallets into SQLAlchemy DB."""

from __future__ import annotations

import json
import logging
from pathlib import Path

from core.auth import hash_password
from core.config import settings
from core.storage import load_json, user_load
from models import Account, Agent, User, Wallet, get_db, init_db

log = logging.getLogger(__name__)


def migrate_json_to_db(force: bool = False) -> dict:
    """One-shot migration. Idempotent unless force=True (then skips existing usernames)."""
    init_db()
    db = get_db()
    stats = {"users": 0, "accounts": 0, "agents": 0, "wallets": 0, "skipped": 0}

    try:
        users_data = load_json("users").get("users", {})
        for username, u in users_data.items():
            existing = db.query(User).filter_by(username=username).first()
            if existing:
                stats["skipped"] += 1
                user = existing
            else:
                user = User(
                    username=username,
                    password_hash=u.get("password_hash") or hash_password(secrets_placeholder()),
                    display_name=u.get("display_name") or username,
                    role=u.get("role") or "user",
                )
                db.add(user)
                db.flush()
                stats["users"] += 1

            # Per-user stores
            accounts = user_load(username, "accounts").get("accounts", {})
            if not accounts:
                accounts = load_json("accounts").get("accounts", {}) if username == "admin" else {}
            for ext_id, acc in accounts.items():
                if db.query(Account).filter_by(owner_id=user.id, external_id=ext_id).first():
                    continue
                db.add(Account(
                    owner_id=user.id,
                    external_id=ext_id,
                    email=acc.get("email") or acc.get("name") or "",
                    status=acc.get("status", "active"),
                    device_id=acc.get("device_id") or "",
                    proxy=acc.get("proxy") or "",
                    meta_json=json.dumps(acc),
                ))
                stats["accounts"] += 1

            agents = user_load(username, "agents").get("agents", {})
            if not agents and username == "admin":
                agents = load_json("agents").get("agents", {})
            for ext_id, ag in agents.items():
                if db.query(Agent).filter_by(owner_id=user.id, external_id=ext_id).first():
                    continue
                db.add(Agent(
                    owner_id=user.id,
                    external_id=ext_id,
                    name=ag.get("name") or ext_id,
                    skill=ag.get("skill") or "",
                    offer_name=ag.get("offer_name") or "",
                    status=ag.get("status") or "idle",
                    progress=float(ag.get("progress") or 0),
                    current_step=ag.get("current_step") or ag.get("step") or "",
                    account_id=ag.get("account_id") or "",
                    device_id=ag.get("device_id") or "",
                    reward_eur=float(ag.get("reward") or ag.get("reward_eur") or 0),
                    last_error=ag.get("last_error") or "",
                    meta_json=json.dumps(ag),
                ))
                stats["agents"] += 1

            wallets = user_load(username, "wallets").get("wallets", {})
            if not wallets and username == "admin":
                wallets = load_json("wallets").get("wallets", {})
            for acc_id, w in wallets.items():
                if db.query(Wallet).filter_by(owner_id=user.id, account_id=acc_id).first():
                    continue
                db.add(Wallet(
                    owner_id=user.id,
                    account_id=acc_id,
                    total_earned=float(w.get("total_earned") or 0),
                    total_spent=float(w.get("total_spent") or 0),
                    pending_rewards=float(w.get("pending_rewards") or 0),
                    currency=w.get("currency") or "EUR",
                    meta_json=json.dumps(w),
                ))
                stats["wallets"] += 1

        db.commit()
        log.info("JSON→DB migration complete: %s", stats)
    except Exception:
        db.rollback()
        log.exception("Migration failed")
        raise
    finally:
        db.close()
    return stats


def secrets_placeholder() -> str:
    import secrets
    return secrets.token_urlsafe(24)
