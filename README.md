Freecash Control Center

Enterprise operations platform for multi-account Freecash automation, agent orchestration, VMOS cloud devices, crypto wallets, and gateway notifications.

Version 3.0.0 (enterprise hardening)


Quick start

  cd freecash-dashboard
  python -m venv venv
  Windows: venv\Scripts\activate
  source venv/bin/activate
  pip install -r requirements.txt
  cp .env.example .env
  Edit .env: set SECRET_KEY, FREECASH_API_KEY, and rotate any leaked credentials

  bash launcher.sh start
  Open http://127.0.0.1:5050

Docker

  cp .env.example .env
  docker compose up --build
  App: http://localhost:5050
  Nginx: http://localhost:8080


What changed in v3

Security
  Env-first secrets, CSRF, CSP and security headers, RBAC on dangerous ops, login lockout, no mnemonic API exposure, no shell=True in crypto and ADB scraper, no query-string API keys, localhost default bind

Architecture
  core, models, services, and blueprints packages; SQLAlchemy models and JSON to DB migrator; Gunicorn WSGI entry

UI
  Design system (Sora and teal), dark, light, and system theme, command palette (Ctrl+K), toasts, analytics tab, premium login

DevOps
  Docker, Compose, Nginx, GitHub Actions CI, health checks, .gitignore

Tests
  Security-focused pytest suite

All previous features (agents, swarm, devices, VMOS, wallets, gateway, Bus Craze, SSE) are preserved.


Architecture

The browser SPA talks to Flask (app.py and blueprints) over session cookies and CSRF tokens. The backend reads and writes JSON store files for compatibility, with SQLAlchemy as the migration target for Postgres or SQLite. External integrations include ADB, VMOS, and Electrum.

Key packages:

  core: config, auth, security, storage
  models: SQLAlchemy ORM (users, agents, wallets, audit logs)
  services/migrate_json.py: one-shot JSON to DB migration
  blueprints/analytics.py: KPIs, timeline, agent health
  static/css/design-system.css and static/js/enterprise.js: premium UI layer


Security (must read)

1. Rotate every secret previously stored in config.json (VMOS, 2Captcha, GrizzlySMS, API keys, passwords). Treat them as compromised if the folder was shared.
2. Copy values into .env. Never commit .env or config.json.
3. Default bind is 127.0.0.1. Use Nginx and TLS for remote access.
4. Open registration is off (ALLOW_OPEN_REGISTRATION=false).
5. Crypto send and config updates require admin.
6. Wallet seed phrases are never returned by the API.
7. CLI auth uses the X-API-Key header only. Optional X-API-Scope: admin.

See docs/SECURITY.md.


API highlights

  GET  /api/health              Public health probe
  GET  /api/csrf                CSRF token
  POST /api/login               Session login and lockout
  GET  /api/analytics/overview  Enterprise KPIs
  GET  /api/stream              SSE live updates
  POST /api/crypto/send         Admin only

Full route map remains in app.py (about 97 endpoints).


Testing

  pytest
  pytest --cov=core --cov=crypto_wallet


Migration: JSON to database

  export DATABASE_URL=postgresql+psycopg://freecash:freecash@localhost:5432/freecash
  export MIGRATE_JSON_ON_STARTUP=true
  python -c "from services.migrate_json import migrate_json_to_db; print(migrate_json_to_db())"

JSON stores remain the default runtime source until you cut over services to ORM reads (JSON_STORE_FALLBACK=true).


Documentation

  docs/SECURITY.md     hardening guide
  docs/DEPLOYMENT.md   production deploy
  docs/ARCHITECTURE.md system design
  CHANGELOG.md         release notes


License and responsibility

Operators are responsible for compliance with Freecash, VMOS, and local laws. Automation and multi-accounting may violate third-party Terms of Service.
