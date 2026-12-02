#!/bin/bash
# Freecash Control Center — Launcher (Linux / WSL / macOS)
# On Windows PowerShell use: .\launcher.ps1 start

DIR="$(cd "$(dirname "$0")" && pwd)"
PID_FILE="$DIR/.dashboard.pid"
LOG_FILE="$DIR/dashboard.log"

pick_python() {
  # Prefer project venv
  if [ -x "$DIR/venv/bin/python" ]; then
    echo "$DIR/venv/bin/python"
    return 0
  fi
  if [ -x "$DIR/venv/Scripts/python.exe" ]; then
    echo "$DIR/venv/Scripts/python.exe"
    return 0
  fi
  # System interpreters that have Flask
  for cmd in python3 python py; do
    if command -v "$cmd" >/dev/null 2>&1; then
      if "$cmd" -c "import flask" 2>/dev/null; then
        command -v "$cmd"
        return 0
      fi
    fi
  done
  return 1
}

PYTHON="$(pick_python)" || {
  echo "No Python with Flask found."
  echo "  Windows:  .\\launcher.ps1 start"
  echo "  Linux:    python3 -m venv venv && source venv/bin/activate && pip install -r requirements.txt"
  exit 1
}

# HOST/PORT from environment or .env (loaded by app.py via python-dotenv)
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-5050}"

case "${1:-start}" in
  start)
    if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
      echo "Control Center already running (PID: $(cat "$PID_FILE"))"
      exit 0
    fi
    echo "Starting Freecash Control Center on ${HOST}:${PORT}..."
    echo "Using: $PYTHON"
    nohup "$PYTHON" "$DIR/app.py" --host "$HOST" --port "$PORT" > "$LOG_FILE" 2>&1 &
    echo $! > "$PID_FILE"
    sleep 1
    if kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
      echo "Running at http://${HOST}:${PORT} (PID: $(cat "$PID_FILE"))"
    else
      echo "Failed to start. Check $LOG_FILE"
      tail -n 20 "$LOG_FILE" 2>/dev/null || true
      rm -f "$PID_FILE"
      exit 1
    fi
    ;;
  stop)
    if [ -f "$PID_FILE" ]; then
      PID=$(cat "$PID_FILE")
      if kill "$PID" 2>/dev/null; then
        echo "Stopped (PID: $PID)"
      fi
      rm -f "$PID_FILE"
    else
      echo "No PID file — trying pkill..."
      pkill -f "app.py" 2>/dev/null && echo "Stopped" || echo "Not running"
    fi
    ;;
  status)
    if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
      echo "Running (PID: $(cat "$PID_FILE")) → http://${HOST}:${PORT}"
      curl -s "http://${HOST}:${PORT}/api/health" | python3 -m json.tool 2>/dev/null || true
    else
      echo "Not running"
    fi
    ;;
  restart)
    bash "$0" stop
    sleep 1
    bash "$0" start
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status}"
    exit 1
    ;;
esac
