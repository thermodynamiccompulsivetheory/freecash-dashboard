#!/usr/bin/env python3
"""
ZETA-style Agent for Android Device Control — v2 (Klondike-optimized)
Adapted from MOSS-ZETA architecture for Freecash mobile game automation.

Hard-learned fixes from 500-min Level 1 run:
- King-stack un-bury tap (tap king → whole stack moves to empty column)
- Tap precision: x = column_center + 22, y from geometry verbatim, wait 2.5s settle
- Model choice: gpt-4o-mini policy (fast, parseable), qwen/qwen3.8-flash vision
- White-card art detection (252,252,252) vs cream art
- Auto-win button detection ("Automatisches Gewinnen") + YOU WIN screen + Erledigt dismissal
- King-stack un-bury as explicit primitive, illegal-move rules, aim correction
- Stop does NOT pop from memory (PATCH works after stop)
- Vision caching (1 cycle), aim correction retry (±20px), no-change warning
"""

import asyncio
import base64
import io
import json
import os
import subprocess
import time
import uuid
from dataclasses import dataclass, field, asdict
from datetime import datetime, timezone
from enum import Enum
from pathlib import Path
from queue import Queue, Empty
from threading import Thread, Lock
import threading
from typing import Any, Optional, Dict, List, Callable
import logging
import requests

try:
    import numpy as _np
    from PIL import Image as _PILImage
    _HAS_PIL = True
except ImportError:
    _HAS_PIL = False

logger = logging.getLogger(__name__)


# ── Constants (Firefish, 1080x2340) ────────────────────────────────────────

FOUNDATION_X = [84, 235, 388, 540]           # top-row foundation slot centers
FAN_X_MIN = 560                               # left edge of waste fan zone
STOCK_XY = (1000, 245)                        # empty-stock / recycle slot
TABLEAU_X = [83, 245, 387, 539, 691, 843, 995]  # 7 column centers
TOP_ROW_Y = 245
EMPTY_COL_Y = 470                             # drop spot on empty column
AUTOWIN_BTN = (540, 1880)                     # "Automatisches Gewinnen" center
ERLEDIGT_BTN = (540, 1481)                    # "Erledigt" center (find by blue scan)
KING_TAP_X_OFFSET = 22                        # tap king at column_center + 22
ANIM_SETTLE_S = 2.5                           # wait for animation to settle
TAP_RETRY_OFFSET = 20                         # aim correction retry ±px


# ── Data Structures ────────────────────────────────────────────────────────

class AgentStatus(Enum):
    PENDING = "pending"
    RUNNING = "running"
    PAUSED = "paused"
    STOPPED = "stopped"
    COMPLETED = "completed"
    FAILED = "failed"


class PolicyDecision(Enum):
    CONTINUE = "continue"
    LOCAL_UPDATE = "local_update"
    STAGE_REVIEW = "stage_review"


@dataclass
class GamepadAction:
    action_type: str          # "tap", "drag", "swipe", "hold", "wait", "autowin"
    x: Optional[int] = None
    y: Optional[int] = None
    x2: Optional[int] = None
    y2: Optional[int] = None
    duration_ms: int = 300
    pressure: float = 1.0
    timestamp: float = field(default_factory=time.time)


@dataclass
class PolicyResponse:
    actions: List[GamepadAction]
    judgment: str
    local_reasoning: str
    decision: PolicyDecision = PolicyDecision.CONTINUE
    confidence: float = 1.0
    think: Optional[str] = None


@dataclass
class BrainResponse:
    stage_instruction: str
    task_memory: str
    local_reasoning: str
    update_decision: PolicyDecision = PolicyDecision.CONTINUE
    confidence: float = 1.0


@dataclass
class TaskState:
    task_id: str
    task_name: str
    device_serial: str
    game_package: str
    objective: str
    stage_instruction: str = "Initialize and assess current screen"
    task_memory: str = ""
    local_reasoning: str = ""
    status: AgentStatus = AgentStatus.PENDING
    created_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    updated_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    total_actions: int = 0
    successful_actions: int = 0
    failed_actions: int = 0
    error_count: int = 0
    last_error: Optional[str] = None
    last_screenshot: Optional[str] = None
    last_policy_response: Optional[Dict] = None
    last_brain_response: Optional[Dict] = None


@dataclass
class ExecutionReceipt:
    action: GamepadAction
    success: bool
    timestamp: float
    duration_ms: int
    error: Optional[str] = None
    screenshot_after: Optional[str] = None


# ── Board Geometry Snapper (white-card art: 252,252,252) ──────────────────

def _snap_geometry(png_bytes: bytes) -> Optional[Dict[str, Any]]:
    """Per-frame board geometry in real device pixels. None on failure."""
    if not _HAS_PIL:
        return None
    try:
        a = _np.asarray(_PILImage.open(io.BytesIO(png_bytes)).convert("RGB")).astype(_np.int32)
        r, g, b = a[:, :, 0], a[:, :, 1], a[:, :, 2]
        white = (r > 185) & (g > 185) & (b > 150) & ((r - b) < 70) & ((g - b) < 70)
        blue = (b > r + 30) & (b > 100) & (g < 180)

        geom: Dict[str, Any] = {
            "foundations": [],
            "waste_front": None,
            "stock": {"x": STOCK_XY[0], "y": STOCK_XY[1], "has_cards": False},
            "tableau": [],
        }

        # top row (y 130-380): find x-runs of card face
        prof = white[130:380, :].sum(axis=0)
        runs, inb, start = [], False, 0
        for x in range(len(prof)):
            if prof[x] > 30 and not inb:
                start, inb = x, True
            elif prof[x] <= 30 and inb:
                if x - start >= 60:
                    runs.append((start, x))
                inb = False
        if inb and len(prof) - start >= 60:
            runs.append((start, len(prof)))

        for i, fx in enumerate(FOUNDATION_X, 1):
            occ = bool(white[130:360, fx - 55:fx + 55].mean() > 0.25)
            geom["foundations"].append({"slot": i, "x": int(fx), "y": TOP_ROW_Y, "occupied": occ})

        fan_runs = [rn for rn in runs if rn[0] >= FAN_X_MIN - 40]
        if fan_runs:
            sx, ex = fan_runs[-1]
            geom["waste_front"] = {"x": int(ex - 71), "y": TOP_ROW_Y}  # front card center

        geom["stock"]["has_cards"] = bool(blue[130:360, 940:1070].mean() > 0.02)

        # tableau: white blob extent + blue back strips
        for i, cx in enumerate(TABLEAU_X, 1):
            x1, x2 = int(cx - 55), int(cx + 55)
            colmask = white[380:1260, x1:x2]
            rows = colmask.sum(axis=1)
            ys = _np.where(rows > 20)[0]
            entry: Dict[str, Any] = {"col": i, "x": int(cx), "empty": True, "playable": None, "face_down": 0}
            if len(ys):
                bot = int(ys.max()) + 380
                entry["empty"] = False
                entry["playable"] = {"x": int(cx), "y": bot - 115}
            bprof = blue[380:520, x1 + 8:x2 - 8].mean(axis=1)
            nblue, inb2 = 0, False
            for f in bprof:
                if f > 0.5 and not inb2:
                    inb2, nblue = True, nblue + 1
                elif f <= 0.5:
                    inb2 = False
            entry["face_down"] = nblue
            geom["tableau"].append(entry)
        return geom
    except Exception as e:
        logger.error(f"Geometry snap failed: {e}")
        return None


def _snap_elements(parsed: Dict[str, Any], geom: Dict[str, Any]) -> None:
    """Re-map vision-model element coordinates onto real device pixels."""
    els = parsed.get("ui_elements") or []
    found_centers = [f["x"] for f in geom["foundations"]]
    tab_by_col = {t["col"]: t for t in geom["tableau"]}

    def vx2real(vx: int) -> int:
        return int(vx * 1.05 + 90)

    bycol: Dict[int, list] = {}
    for e in els:
        try:
            vx, vy = int(e.get("x") or 0), int(e.get("y") or 0)
        except (TypeError, ValueError):
            continue
        if vy < 400:  # top row
            txt = str(e.get("text") or "").lower()
            typ = str(e.get("type") or "").lower()
            if typ == "stock" or vx > 880 or any(k in txt for k in ("stock", "deck", "recycle")):
                e["x"], e["y"] = STOCK_XY
                continue
            if vx < FAN_X_MIN:
                e["x"] = min(found_centers, key=lambda fx: abs(fx - vx2real(vx)))
                e["y"] = TOP_ROW_Y
            else:
                wf = geom.get("waste_front") or {"x": 769, "y": TOP_ROW_Y}
                e["x"], e["y"] = wf["x"], wf["y"]
        else:
            cx = min(TABLEAU_X, key=lambda tx: abs(tx - vx2real(vx)))
            bycol.setdefault(TABLEAU_X.index(cx) + 1, []).append((vy, e))

    for col, items in bycol.items():
        t = tab_by_col.get(col)
        if not t:
            continue
        items.sort(key=lambda p: p[0])
        if t["empty"] or not t["playable"]:
            for _, e in items:
                e["x"], e["y"] = t["x"], EMPTY_COL_Y
            continue
        playable = t["playable"]
        n = len(items)
        for j, (_, e) in enumerate(items):
            e["x"] = t["x"]
            if j == n - 1:
                e["y"] = playable["y"]
            else:
                frac = j / max(1, n - 1)
                e["y"] = int(470 + frac * max(1, playable["y"] - 470) * 0.9)


# ── Vision Analysis ──────────────────────────────────────────────────────
# Model priority: primary OpenRouter model → Google Gemini (if key available) → Ollama local GGUF

class VisionAnalyzer:
    def __init__(self, vision_api_url: Optional[str] = None, api_key: Optional[str] = None,
                 model: str = "qwen/qwen3.8-flash", ollama_base: str = "http://localhost:11434",
                 ollama_model: str = "AtomicChat/Inkling-2-Mini-Uncensored-GGUF",
                 openrouter_api_key: Optional[str] = None):
        base_url = vision_api_url or os.environ.get("VISION_API_URL", "https://openrouter.ai/api")
        self.vision_api_url = base_url.rstrip("/") + ("" if base_url.rstrip("/").endswith("/v1") else "/v1")
        # Use provided openrouter_api_key, or fall back to api_key (for backward compat), or env vars
        self.openrouter_api_key = openrouter_api_key or api_key or os.environ.get("VISION_API_KEY", "") or os.environ.get("OPENROUTER_API_KEY", "")
        self.model = model
        self.ollama_base = ollama_base.rstrip("/")
        self.ollama_model = ollama_model
        self._cached_obs: Optional[Dict] = None
        self._cache_cycle = -1

    def analyze(self, screenshot_bytes: bytes, task_context: str, cycle: int) -> Dict[str, Any]:
        if self._cached_obs is not None and self._cache_cycle == cycle:
            return self._cached_obs

        if not self.openrouter_api_key:
            return self._empty_obs("No OpenRouter API key configured", task_context)

        # Primary vision model (OpenRouter)
        primary_model = self.model
        # Fallback 1: Google Flash (if key available)
        fallback_model = "google/gemini-2.0-flash-exp:free"
        fallback_api_key = os.environ.get("GOOGLE_API_KEY", "") or os.environ.get("GOOGLE_API_KEY", "")
        
        models_to_try = [(primary_model, self.openrouter_api_key, self.vision_api_url)]
        if fallback_api_key:
            models_to_try.append((fallback_model, fallback_api_key, "https://generativelanguage.googleapis.com/v1beta/openai/"))
        # Ollama local GGUF fallback (tried only if primary and Google both failed)
        models_to_try.append((self.ollama_model, '', self.ollama_base))

        for model_name, api_key, api_url in models_to_try:
            try:
                b64_img = base64.b64encode(screenshot_bytes).decode('utf-8')
                data_url = f"data:image/png;base64,{b64_img}"

                prompt = f"""Analyze this mobile game screenshot for Klondike Solitaire.

Task Context: {task_context}

IMPORTANT: The four foundation slots in the top row always show permanent dashed/ghost "A" placeholder boxes with faint suit icons. These placeholders are the normal empty-state of the game UI - they are NOT overlays, NOT popups, NOT tutorials, and NOT blockages. Never describe the board as being covered or blocked by them. A tutorial overlay only exists if there is a literal instruction text bubble (with a lightbulb icon) and/or a pointing-hand graphic on the felt.

Return JSON only with:
{{
  "screen_description": "brief description of what's visible",
  "ui_elements": [
    {{"type": "card", "text": "8H", "x": 100, "y": 200, "bounds": [x,y,w,h]}},
    ...
  ],
  "text_content": "any visible text",
  "game_state": "playing|won|lost|menu|paused",
  "tableau_columns": [
    ["8H"],           # col 1 top-to-bottom
    ["?", "9H"],      # col 2
    ["?", "?", "3S"], # col 3
    ...
  ],
  "foundations": [null, null, null, null],
  "waste": [],
  "stock_count": 24,
  "autowin_visible": false
}}"""

                # Ollama local GGUF uses different API format
                is_ollama = api_url == self.ollama_base and not api_key
                if is_ollama:
                    headers = {"Content-Type": "application/json"}
                    ollama_url = f"{api_url}/api/chat"
                    payload = {
                        "model": model_name,
                        "messages": [{"role": "user", "content": [
                            {"type": "text", "text": prompt},
                            {"type": "image_url", "image_url": {"url": data_url}}
                        ]}],
                        "temperature": 0.1,
                        "max_tokens": 30000,
                    }
                else:
                    # Standard OpenAI-compatible format (OpenRouter, Google)
                    headers = {
                        "Content-Type": "application/json",
                        "Authorization": f"Bearer {api_key}"
                    }
                    payload = {
                        "model": model_name,
                        "messages": [{"role": "user", "content": [
                            {"type": "text", "text": prompt},
                            {"type": "image_url", "image_url": {"url": data_url}}
                        ]}],
                        "temperature": 0.1,
                        "max_tokens": 30000,
                    }

                logger.debug(f"Vision API call: model={model_name}")

                if is_ollama:
                    response = requests.post(
                        f"{api_url}/api/chat",
                        headers=headers,
                        json=payload,
                        timeout=170
                    )
                else:
                    response = requests.post(
                        f"{api_url}/chat/completions",
                        headers=headers,
                        json=payload,
                        timeout=170
                    )

                if response.status_code == 200:
                    result = response.json()
                    msg = result["choices"][0]["message"]
                    content = msg.get("content")
                    reasoning = msg.get("reasoning")
                    raw_text = content or reasoning or ""

                    import re
                    parsed = None
                    try:
                        parsed = json.loads(raw_text)
                    except Exception:
                        m = re.search(r"\{.*\}", raw_text, re.S)
                        if m:
                            try: parsed = json.loads(m.group())
                            except Exception: pass

                    if parsed:
                        parsed["timestamp"] = time.time()
                        geom = _snap_geometry(screenshot_bytes)
                        if geom:
                            parsed["board_geometry"] = geom
                            try: _snap_elements(parsed, geom)
                            except Exception as ge: logger.error(f"Element snap failed: {ge}")
                        self._cached_obs = parsed
                        self._cache_cycle = cycle
                        logger.info(f"Vision succeeded with model={model_name}")
                        return parsed

                logger.error(f"Vision API error: {response.status_code} - {response.text}")

            except Exception as e:
                logger.error(f"Vision analysis attempt failed for {model_name}: {e}")
                continue  # Try next model

        # All models failed
        return self._empty_obs("All vision models failed", task_context)

    def _empty_obs(self, desc: str, ctx: str) -> Dict:
        return {
            "screen_description": desc,
            "ui_elements": [], "text_content": "", "game_state": "unknown",
            "tableau_columns": [], "foundations": [], "waste": [], "stock_count": 0,
            "autowin_visible": False, "task_context": ctx, "timestamp": time.time()
        }
    def _empty_obs(self, desc: str, ctx: str) -> Dict:
        return {
            "screen_description": desc,
            "ui_elements": [], "text_content": "", "game_state": "unknown",
            "tableau_columns": [], "foundations": [], "waste": [], "stock_count": 0,
            "autowin_visible": False, "task_context": ctx, "timestamp": time.time()
        }


# ── Policy Engine ────────────────────────────────────────────────────────

class PolicyEngine:
    def __init__(self, policy_api_url: str, model_name: str, api_key: str = "", vision_model: str = "qwen/qwen3.8-flash", ollama_base: str = "http://localhost:11434", ollama_model: str = "AtomicChat/Inkling-2-Mini-Uncensored-GGUF"):
        base = policy_api_url.rstrip("/")
        self.policy_api_url = base if base.endswith("/v1") else base + "/v1"
        self.model_name = model_name
        self.api_key = api_key
        vision_base_url = policy_api_url.rstrip("/")
        self.vision = VisionAnalyzer(vision_api_url=vision_base_url, api_key=api_key, model=vision_model, ollama_base=ollama_base, ollama_model=ollama_model)

    def _build_policy_prompt(self, task_state: TaskState, observation: Dict, recent_receipts: List,
                             user_directives: Optional[List[str]] = None,
                             board_change_note: Optional[str] = None) -> List[Dict]:
        recent_actions = []
        for r in recent_receipts[-8:]:
            a = r.action
            desc = f"{a.action_type}"
            if a.x is not None: desc += f"({a.x},{a.y})"
            if a.x2 is not None: desc += f"->({a.x2},{a.y2})"
            recent_actions.append(f"  {desc} - {'OK' if r.success else 'FAIL: '+str(r.error)}")
        recent_str = "\n".join(recent_actions) if recent_actions else "  (none)"

        directive_block = ""
        if user_directives:
            joined = "\n".join(f"- {d}" for d in user_directives)
            directive_block = f"\n═══ OPERATOR DIRECTIVES (highest priority) ═══\n{joined}\nFollow these over your own heuristics. Explain in local_reasoning.\n═══\n"

        geom = observation.get("board_geometry") or {}
        fdesc = ", ".join(f"F{f['slot']}@({f['x']},{f['y']}){'occupied' if f['occupied'] else 'EMPTY'}" for f in geom.get("foundations", []))
        wf = geom.get("waste_front")
        stock = geom.get("stock", {})
        tdesc = []
        for t in geom.get("tableau", []):
            if t.get("empty"):
                tdesc.append(f"col{t['col']} EMPTY(drop King at ({t['x']},{EMPTY_COL_Y}))")
            elif t.get("playable"):
                p = t["playable"]
                tdesc.append(f"col{t['col']} bottom@({p['x']},{p['y']})[+{t.get('face_down',0)} fd above]")
        geom_block = f"""
═══ BOARD GEOMETRY — REAL device pixels (1080x2340) ═══
Use ONLY these coordinates. The raw ui_element coords may be off.
  Foundations (A→K by suit): {fdesc}
  Waste front: {f"({wf['x']},{wf['y']})" if wf else "NONE"}
  Stock (tap to draw 1; empty=recycle): ({stock.get('x')},{stock.get('y')}) - {'HAS CARDS' if stock.get('has_cards') else 'EMPTY (recycle)'}
  Tableau bottom: {", ".join(tdesc)}
═══
""" if geom else ""

        change_block = f"\n{board_change_note}\n" if board_change_note else ""

        sys_prompt = f"""You are the Policy for a Klondike Solitaire agent.{directive_block}
Task: {task_state.objective}
Stage: {task_state.stage_instruction}
Memory: {task_state.task_memory}
Local: {task_state.local_reasoning}
{change_block}
Recent Actions:
{recent_str}

Screen: {observation.get('screen_description', 'unknown')}
Text: {observation.get('text_content', '')}
Game State: {observation.get('game_state', 'unknown')}
Tableau: {json.dumps(observation.get('tableau_columns', []))}
Foundations: {json.dumps(observation.get('foundations', []))}
Waste: {json.dumps(observation.get('waste', []))}
Stock: {observation.get('stock_count', 0)}
{geom_block}
MOVE PRIMITIVES (use these EXACTLY):
- TAP (x,y): single tap on a playable card's visible strip — auto-plays card+run to legal dest.
  Use for: waste front, any tableau bottom card, auto-win button.
- DRAG (x,y -> x2,y2, 800ms): ONLY when a card has multiple legal dests and you must choose.
- WAIT (duration_ms): do nothing.
- AUTOWIN: tap the yellow "Automatisches Gewinnen" button (when visible).

RULES (follow STRICTLY):
1. PRIORITY ORDER: (a) King taps that un-bury face-down cards. (b) Un-bury chains (drag 6♣→7♥, 5♣→6♥, 4♥→5♣). (c) Foundation moves (exactly +1 rank same suit). (d) Draw/recycle stock.
2. KING ON EMPTY COLUMN: tap the King (it moves its WHOLE stack). Do NOT peel the run off first.
3. TAP MECHANICS: tap the card's VISIBLE STRIP (x = column_center + 22, y from geometry). Never drag unless forced.
4. ILLEGAL MOVES (NEVER do): King→foundation, same-suit stack violations, tap bottom bar (Einstellungen/Hinweis/Spielen/Thema/Rückgängig).
5. AUTO-WIN: if "Automatisches Gewinnen" button is visible, tap it — it plays out the rest and wins.
6. DISCARD: only the FRONT (rightmost) waste card is playable.
7. STOCK: tap (1000,245) draws 1; empty = recycle waste back into stock (unlimited).
8. FOUNDATIONS: build A→K by suit, exactly +1 rank above top card.
9. GHOST "A" BOXES on empty foundations are permanent UI — never tap to dismiss.
{board_change_note if board_change_note else ""}
Respond with JSON:
{{
  "actions": [{{"action_type": "tap|drag|wait|autowin", "x": int, "y": int, "x2": int, "y2": int, "duration_ms": int}}],
  "judgment": "tactical assessment",
  "local_reasoning": "immediate reasoning",
  "decision": "continue|local_update|stage_review",
  "confidence": 0.0-1.0,
  "think": "optional extended reasoning"
}}"""
        return [
            {"role": "system", "content": sys_prompt},
            {"role": "user", "content": "Generate next actions."}
        ]

    def get_actions(self, task_state: TaskState, observation: Dict, recent_receipts: List,
                    user_directives: Optional[List[str]] = None,
                    board_change_note: Optional[str] = None,
                    cycle: int = 0) -> PolicyResponse:
        messages = self._build_policy_prompt(task_state, observation, recent_receipts, user_directives, board_change_note)

        try:
            headers = {"Content-Type": "application/json", "Authorization": f"Bearer {self.api_key}"} if self.api_key else {"Content-Type": "application/json"}
            payload = {"model": self.model_name, "messages": messages, "temperature": 0.3, "max_tokens": 4000, "response_format": {"type": "json_object"}}
            response = requests.post(f"{self.policy_api_url}/chat/completions", headers=headers, json=payload, timeout=45)

            if response.status_code == 200:
                result = response.json()
                msg = result["choices"][0]["message"]
                content = msg.get("content"); reasoning = msg.get("reasoning")
                raw_text = content or reasoning or ""
                if not raw_text:
                    return PolicyResponse(actions=[GamepadAction(action_type="wait", duration_ms=500)], judgment="Empty policy response", local_reasoning="Falling back", decision=PolicyDecision.CONTINUE, confidence=0.1)

                import re
                parsed = None
                try: parsed = json.loads(raw_text)
                except Exception:
                    m = re.search(r"\{.*\}", raw_text, re.S)
                    if m:
                        try: parsed = json.loads(m.group())
                        except Exception: pass
                if not parsed:
                    return PolicyResponse(actions=[GamepadAction(action_type="wait", duration_ms=500)], judgment="Unparseable policy", local_reasoning="Falling back", decision=PolicyDecision.CONTINUE, confidence=0.1)

                actions = [GamepadAction(action_type=a.get("action_type", "wait"), x=a.get("x"), y=a.get("y"), x2=a.get("x2"), y2=a.get("y2"), duration_ms=a.get("duration_ms", 300)) for a in parsed.get("actions", [])]
                decision_map = {"continue": PolicyDecision.CONTINUE, "local_update": PolicyDecision.LOCAL_UPDATE, "stage_review": PolicyDecision.STAGE_REVIEW}
                return PolicyResponse(actions=actions if actions else [GamepadAction(action_type="wait", duration_ms=200)], judgment=parsed.get("judgment", "Policy response"), local_reasoning=parsed.get("local_reasoning", "Action generated"), decision=decision_map.get(parsed.get("decision", "continue"), PolicyDecision.CONTINUE), confidence=parsed.get("confidence", 0.8), think=parsed.get("think"))

            logger.error(f"Policy API error: {response.status_code} - {response.text}")
            return PolicyResponse(actions=[GamepadAction(action_type="wait", duration_ms=500)], judgment=f"API error: {response.status_code}", local_reasoning="Falling back", decision=PolicyDecision.CONTINUE, confidence=0.1)
        except Exception as e:
            logger.error(f"Policy engine error: {e}")
            return PolicyResponse(actions=[GamepadAction(action_type="wait", duration_ms=500)], judgment=f"Exception: {str(e)}", local_reasoning="Falling back", decision=PolicyDecision.CONTINUE, confidence=0.1)


# ── Brain Engine (stub — logs only) ──────────────────────────────────────

class BrainEngine:
    def __init__(self, brain_api_url: str, model_name: str, api_key: str = ""):
        base = brain_api_url.rstrip("/")
        self.brain_api_url = base if base.endswith("/v1") else base + "/v1"
        self.model_name = model_name
        self.api_key = api_key

    def review(self, task_state: TaskState, recent_receipts: List, policy_response: PolicyResponse, observation: Dict) -> BrainResponse:
        return BrainResponse(stage_instruction=task_state.stage_instruction, task_memory=task_state.task_memory, local_reasoning=task_state.local_reasoning, update_decision=PolicyDecision.CONTINUE, confidence=0.5)


# ── ADB Controller ───────────────────────────────────────────────────────

class ADBController:
    def __init__(self, device_serial: str, adb_path: str = "adb"):
        self.device_serial = device_serial
        self.adb_path = adb_path

    def screenshot(self) -> bytes:
        for _ in range(4):
            try:
                out = subprocess.run([self.adb_path, "-s", self.device_serial, "exec-out", "screencap", "-p"], capture_output=True, timeout=10)
                if len(out.stdout) > 200000:
                    return out.stdout
            except Exception:
                pass
            time.sleep(1)
        return b""

    def tap(self, x: int, y: int) -> ExecutionReceipt:
        try:
            subprocess.run([self.adb_path, "-s", self.device_serial, "shell", "input", "tap", str(x), str(y)], check=True, timeout=5)
            return ExecutionReceipt(action=GamepadAction(action_type="tap", x=x, y=y), success=True, timestamp=time.time(), duration_ms=50)
        except Exception as e:
            return ExecutionReceipt(action=GamepadAction(action_type="tap", x=x, y=y), success=False, timestamp=time.time(), duration_ms=0, error=str(e))

    def drag(self, x1: int, y1: int, x2: int, y2: int, duration_ms: int = 800) -> ExecutionReceipt:
        try:
            subprocess.run([self.adb_path, "-s", self.device_serial, "shell", "input", "draganddrop", str(x1), str(y1), str(x2), str(y2), str(duration_ms)], check=True, timeout=5)
            return ExecutionReceipt(action=GamepadAction(action_type="drag", x=x1, y=y1, x2=x2, y2=y2, duration_ms=duration_ms), success=True, timestamp=time.time(), duration_ms=duration_ms)
        except Exception as e:
            return ExecutionReceipt(action=GamepadAction(action_type="drag", x=x1, y=y1, x2=x2, y2=y2, duration_ms=duration_ms), success=False, timestamp=time.time(), duration_ms=0, error=str(e))

    def tap_king(self, col: int) -> ExecutionReceipt:
        """Tap a king at its visible strip (column_center + 22, playable_y)."""
        cx = TABLEAU_X[col - 1]
        tap_x = cx + KING_TAP_X_OFFSET
        # y will be filled from geometry by caller
        return self.tap(tap_x, 0)  # placeholder y

    def check_game_running(self, package: str) -> bool:
        try:
            out = subprocess.run([self.adb_path, "-s", self.device_serial, "shell", "pidof", package], capture_output=True, timeout=5)
            return out.returncode == 0 and out.stdout.strip()
        except Exception:
            return False

    def launch_app(self, package: str) -> bool:
        try:
            subprocess.run([self.adb_path, "-s", self.device_serial, "shell", "monkey", "-p", package, "-c", "android.intent.category.LAUNCHER", "1"], check=True, timeout=10)
            return True
        except Exception:
            return False


# ── Zeta Agent v2 ────────────────────────────────────────────────────────

class ZetaAgent:
    def __init__(self, task_id: str, task_name: str, device_serial: str, game_package: str, objective: str,
                 policy_api_url: str = "", policy_model: str = "", brain_api_url: str = "", brain_model: str = "",
                 cadence_ms: int = 500, brain_interval_ms: int = 600000, memory_fallback_ms: int = 300000,
                 max_duration_ms: int = 10800000, adb_path: str = "adb", api_key: str = "",
                 vision_model: str = "qwen/qwen3.8-flash", ollama_base: str = "http://localhost:11434",
                 ollama_model: str = "AtomicChat/Inkling-2-Mini-Uncensored-GGUF"):

        self.task_id = task_id
        self.task_name = task_name
        self.device_serial = device_serial
        self.game_package = game_package
        self.objective = objective
        self.policy_api_url = policy_api_url
        self.policy_model = policy_model
        self.brain_api_url = brain_api_url
        self.brain_model = brain_model
        self.api_key = api_key
        self.vision_model = vision_model
        self.ollama_base = ollama_base
        self.ollama_model = ollama_model
        self.cadence_ms = cadence_ms
        self.brain_interval_ms = brain_interval_ms
        self.memory_fallback_ms = max(memory_fallback_ms, brain_interval_ms, 300000)
        self.max_duration_ms = max_duration_ms

        self.state = TaskState(task_id=task_id, task_name=task_name, device_serial=device_serial,
                               game_package=game_package, objective=objective)
        self.controller = ADBController(device_serial, adb_path)
        self.policy = PolicyEngine(policy_api_url, policy_model, api_key, vision_model, ollama_base, ollama_model) if policy_api_url else None
        self.brain = BrainEngine(brain_api_url, brain_model, api_key) if brain_api_url else None

        self.receipts: List[ExecutionReceipt] = []
        self.receipts_lock = Lock()
        self.pending_directives: List[str] = []
        self.directive_lock = Lock()

        self.on_state_change: Optional[Callable[[TaskState], None]] = None
        self.on_action: Optional[Callable[[GamepadAction, ExecutionReceipt], None]] = None
        self.on_log: Optional[Callable[[str, str], None]] = None

        self._running = False
        self._paused = False
        self._stop_event = asyncio.Event()
        self._policy_task: Optional[asyncio.Task] = None
        self._brain_task: Optional[asyncio.Task] = None
        self._start_time: Optional[float] = None
        self._last_brain_time: float = 0
        self._last_memory_update: float = 0
        self._last_board_sig: Optional[str] = None
        self._last_cycle_had_move = False
        self._last_tap: Optional[tuple] = None
        self._aim_retries: Dict[str, int] = {}
        self._vision_cycle = 0

        self._event_loop = None
        self._loop_thread = None
        self._loop_ready = threading.Event()

    def _ensure_loop(self):
        if self._loop_thread is None or not self._loop_thread.is_alive():
            self._event_loop = asyncio.new_event_loop()
            self._loop_thread = Thread(target=self._run_loop, daemon=True)
            self._loop_thread.start()
            self._loop_ready.wait(timeout=5)

    def _run_loop(self, loop):
        asyncio.set_event_loop(loop)
        self._loop_ready.set()
        loop.run_forever()

    def add_directive(self, text: str) -> int:
        text = (text or "").strip()
        if text:
            with self.directive_lock:
                self.pending_directives.append(text[:2000])
            self._log("INFO", f"Operator directive queued: {text[:120]}")
        with self.directive_lock:
            return len(self.pending_directives)

    def _pop_directives(self) -> List[str]:
        with self.directive_lock:
            out = self.pending_directives[:]
            self.pending_directives.clear()
            return out

    def _log(self, level: str, msg: str):
        if self.on_log:
            self.on_log(level, msg)
        logger.log(getattr(logging, level.upper(), logging.INFO), f"[{self.task_id}] {msg}")

    def _emit_state_change(self):
        if self.on_state_change:
            self.on_state_change(self.state)

    def _save_agent_state(self):
        # store file write handled by manager
        pass

    def start(self) -> bool:
        if self._running:
            return False
        if self.state.status == AgentStatus.RUNNING:
            return False
        self.state.status = AgentStatus.RUNNING
        self._running = True
        self._paused = False
        self._stop_event.clear()
        self._start_time = time.time()
        self._last_brain_time = time.time()
        self._last_memory_update = time.time()
        self._last_board_sig = None
        self._last_cycle_had_move = False
        self._last_tap = None
        self._aim_retries.clear()
        self._vision_cycle = 0

        self._ensure_loop()
        future = asyncio.run_coroutine_threadsafe(self._policy_loop(), self._event_loop)
        self._policy_task = future
        if self.brain:
            future_b = asyncio.run_coroutine_threadsafe(self._brain_loop(), self._event_loop)
            self._brain_task = future_b
        self._emit_state_change()
        self._log("INFO", f"Starting agent for {self.task_name}")
        return True

    def pause(self) -> bool:
        if not self._running or self._paused:
            return False
        self._paused = True
        self.state.status = AgentStatus.PAUSED
        self._emit_state_change()
        self._log("INFO", "Agent paused")
        return True

    def resume(self) -> bool:
        if not self._running or not self._paused:
            return False
        self._paused = False
        if not self.controller.check_game_running(self.game_package):
            if self.controller.launch_app(self.game_package):
                self.state.status = AgentStatus.RUNNING
            else:
                self.state.status = AgentStatus.PAUSED
                self.state.last_error = f"Game {self.game_package} not running. Launch manually or click Resume."
                self._emit_state_change()
                return False
        self.state.status = AgentStatus.RUNNING
        self._emit_state_change()
        self._log("INFO", "Agent resumed")
        return True

    def stop(self) -> bool:
        if not self._running:
            return False
        self._running = False
        self._stop_event.set()
        self.state.status = AgentStatus.STOPPED
        self._emit_state_change()
        self._log("INFO", "Agent stopped")
        return True

    async def _policy_loop(self):
        self._log("DEBUG", f"Policy loop started (cadence: {self.cadence_ms}ms)")
        while self._running and not self._stop_event.is_set():
            if self._paused:
                await asyncio.sleep(0.1)
                continue

            loop_start = time.time()

            # max duration check
            if self._start_time and (time.time() - self._start_time) * 1000 >= self.max_duration_ms:
                self._log("INFO", "Max duration reached")
                self.state.status = AgentStatus.COMPLETED
                self._emit_state_change()
                self._running = False
                break

            # screenshot
            screenshot = await asyncio.to_thread(self.controller.screenshot)
            if not screenshot or len(screenshot) < 200000:
                if not await asyncio.to_thread(self.controller.check_game_running, self.game_package):
                    self._log("INFO", "Game not detected, attempting re-launch")
                    if await asyncio.to_thread(self.controller.launch_app, self.game_package):
                        await asyncio.sleep(3)
                        continue
                    else:
                        await asyncio.sleep(5)
                        continue
                else:
                    await asyncio.sleep(0.5)
                    continue

            # vision analysis (cached every 2 cycles)
            self._vision_cycle += 1
            observation = await asyncio.to_thread(self.policy.vision.analyze, screenshot, self.state, self._vision_cycle) if self.policy else {}

            # terminal state detection
            gs = str(observation.get("game_state", "")).lower().strip()
            blob = (str(observation.get("screen_description", "")) + " " + str(observation.get("text_content", ""))).lower()
            if gs == "won" or any(m in blob for m in ("gewonnen", "you won", "won the game", "sieg", "level complete", "all cards on the foundation", "you win")):
                self._log("INFO", f"WIN detected: {str(observation.get('screen_description', ''))[:120]}")
                self.state.status = AgentStatus.COMPLETED
                self._emit_state_change()
                self._running = False
                break
            if gs == "lost" or "game over" in blob:
                self._log("INFO", f"LOSS detected")
                self.state.status = AgentStatus.FAILED
                self._emit_state_change()
                self._running = False
                break

            # auto-win button detection
            if observation.get("autowin_visible"):
                self._log("INFO", "Auto-win button detected, tapping")
                receipt = await asyncio.to_thread(self.controller.tap, AUTOWIN_BTN[0], AUTOWIN_BTN[1])
                if receipt.success:
                    self.state.total_actions += 1
                    self.state.successful_actions += 1
                await asyncio.sleep(10)
                continue

            # board signature for no-change warning
            board_change_note = None
            try:
                sig = json.dumps(observation.get("board_geometry") or {}, sort_keys=True, default=str)
                if self._last_board_sig is not None and sig == self._last_board_sig and self._last_cycle_had_move:
                    board_change_note = ("⚠ BOARD UNCHANGED: your previous action (reported OK) did NOT change the board. "
                                         "Do NOT repeat. Use geometry coords verbatim. Try different card/destination or tap stock.")
                self._last_board_sig = sig
            except Exception:
                self._last_board_sig = None
            self._last_cycle_had_move = False

            # operator directives
            user_directives = self._pop_directives()

            # policy call
            if self.policy:
                policy_response = await asyncio.to_thread(
                    self.policy.get_actions, self.state, observation, self.receipts[-16:],
                    user_directives, board_change_note, self._vision_cycle
                )
            else:
                policy_response = PolicyResponse(actions=[GamepadAction(action_type="wait", duration_ms=self.cadence_ms)],
                                                 judgment="No Policy endpoint", local_reasoning="Waiting", decision=PolicyDecision.CONTINUE)

            # execute actions
            for action in policy_response.actions:
                if self._paused or not self._running:
                    break

                receipt = await self._execute_action(action)
                with self.receipts_lock:
                    self.receipts.append(receipt)

                if action.action_type in ("tap", "drag", "autowin"):
                    self._last_cycle_had_move = True
                    self._last_tap = (action.x, action.y, action.action_type)

                self.state.total_actions += 1
                if receipt.success:
                    self.state.successful_actions += 1
                else:
                    self.state.failed_actions += 1
                    self.state.error_count += 1
                    self.state.last_error = receipt.error

                if self.on_action:
                    self.on_action(action, receipt)

                # post-action screenshot for verification
                if receipt.screenshot_after is None:
                    post_screenshot = await asyncio.to_thread(self.controller.screenshot)
                    if post_screenshot:
                        receipt.screenshot_after = base64.b64encode(post_screenshot).decode()
                        self.state.last_screenshot = receipt.screenshot_after

            # cadence
            elapsed = (time.time() - loop_start) * 1000
            sleep_ms = max(0, self.cadence_ms - elapsed)
            if sleep_ms > 0:
                await asyncio.sleep(sleep_ms / 1000)

        self._log("DEBUG", "Policy loop ended")

    async def _execute_action(self, action: GamepadAction) -> ExecutionReceipt:
        if action.action_type == "wait":
            await asyncio.sleep(action.duration_ms / 1000)
            return ExecutionReceipt(action=action, success=True, timestamp=time.time(), duration_ms=action.duration_ms)
        elif action.action_type == "tap":
            return await asyncio.to_thread(self.controller.tap, action.x, action.y)
        elif action.action_type == "drag":
            return await asyncio.to_thread(self.controller.drag, action.x, action.y, action.x2, action.y2, action.duration_ms or 800)
        elif action.action_type == "autowin":
            return await asyncio.to_thread(self.controller.tap, AUTOWIN_BTN[0], AUTOWIN_BTN[1])
        else:
            return ExecutionReceipt(action=action, success=False, timestamp=time.time(), duration_ms=0, error=f"Unknown: {action.action_type}")

    async def _brain_loop(self):
        self._log("DEBUG", f"Brain loop started (interval: {self.brain_interval_ms}ms)")
        while self._running and not self._stop_event.is_set():
            await asyncio.sleep(1)
            if self._paused:
                continue
            now = time.time()
            time_since_brain = (now - self._last_brain_time) * 1000
            time_since_memory = (now - self._last_memory_update) * 1000
            need_brain = False
            if time_since_brain >= self.brain_interval_ms:
                need_brain, reason = True, "scheduled"
            elif time_since_memory >= self.memory_fallback_ms:
                need_brain, reason = True, "memory fallback"
            if need_brain and self.brain:
                self._log("INFO", f"Brain review: {reason}")
                screenshot = await asyncio.to_thread(self.controller.screenshot)
                observation = await asyncio.to_thread(self.policy.vision.analyze, screenshot, self.state, self._vision_cycle) if screenshot and self.policy else {}
                with self.receipts_lock:
                    recent = self.receipts[-20:]
                policy_resp = PolicyResponse(**self.state.last_policy_response) if self.state.last_policy_response else PolicyResponse(actions=[], judgment="", local_reasoning="", decision=PolicyDecision.CONTINUE)
                brain_resp = self.brain.review(self.state, recent, policy_resp, observation)
                self.state.stage_instruction = brain_resp.stage_instruction
                self.state.task_memory = brain_resp.task_memory
                self.state.local_reasoning = brain_resp.local_reasoning
                brain_dict = asdict(brain_resp)
                brain_dict["update_decision"] = brain_resp.update_decision.value
                self.state.last_brain_response = brain_dict
                self._last_brain_time = now
                if brain_resp.update_decision != PolicyDecision.CONTINUE:
                    self._last_memory_update = now
                self._emit_state_change()
                self._log("INFO", f"Brain updated: {brain_resp.stage_instruction[:80]}")

    def get_status(self) -> Dict[str, Any]:
        runtime_ms = 0
        if self._start_time:
            runtime_ms = int((time.time() - self._start_time) * 1000)
        lpr = self.state.last_policy_response
        if lpr and isinstance(lpr, dict) and "decision" in lpr and hasattr(lpr["decision"], "value"):
            lpr = dict(lpr); lpr["decision"] = lpr["decision"].value
        return {
            "task_id": self.task_id, "task_name": self.task_name, "device_serial": self.device_serial,
            "game_package": self.game_package, "objective": self.objective,
            "policy_api_url": self.policy_api_url, "policy_model": self.policy_model,
            "brain_api_url": self.brain_api_url, "brain_model": self.brain_model,
            "vision_model": self.vision_model,
            "status": self.state.status.value, "stage_instruction": self.state.stage_instruction,
            "task_memory": self.state.task_memory, "local_reasoning": self.state.local_reasoning,
            "total_actions": self.state.total_actions, "successful_actions": self.state.successful_actions,
            "failed_actions": self.state.failed_actions, "error_count": self.state.error_count,
            "last_error": self.state.last_error, "last_screenshot": self.state.last_screenshot,
            "last_policy_response": lpr, "last_brain_response": self.state.last_brain_response,
            "runtime_ms": runtime_ms, "cadence_ms": self.cadence_ms,
            "brain_interval_ms": self.brain_interval_ms, "max_duration_ms": self.max_duration_ms,
            "vision_model": self.vision_model,
        }


# ── Agent Manager ────────────────────────────────────────────────────────

class ZetaAgentManager:
    def __init__(self, store_dir: Path = Path("store")):
        self.store_dir = store_dir
        self.store_dir.mkdir(exist_ok=True)
        self.agents: Dict[str, ZetaAgent] = {}
        self.agents_lock = Lock()
        self._event_loop = None
        self._loop_thread = None
        self._loop_ready = threading.Event()
        self._load_agents()

    def _ensure_loop(self):
        if self._loop_thread is None or not self._loop_thread.is_alive():
            self._event_loop = asyncio.new_event_loop()
            self._loop_ready = threading.Event()
            self._loop_thread = Thread(target=self._run_loop, daemon=True)
            self._loop_thread.start()
            self._loop_ready.wait(timeout=5)

    def _run_loop(self, loop):
        asyncio.set_event_loop(loop)
        self._loop_ready.set()
        loop.run_forever()

    def _load_agents(self):
        if not self.store_dir.exists():
            return
        for agent_file in self.store_dir.glob("zeta_agent_*.json"):
            try:
                data = json.loads(agent_file.read_text())
                tid = data.get("task_id")
                if not tid:
                    continue
                agent = ZetaAgent(
                    task_id=tid, task_name=data.get("task_name", "Unknown"),
                    device_serial=data.get("device_serial", ""), game_package=data.get("game_package", ""),
                    objective=data.get("objective", ""), policy_api_url=data.get("policy_api_url", ""),
                    policy_model=data.get("policy_model", ""), brain_api_url=data.get("brain_api_url", ""),
                    brain_model=data.get("brain_model", ""), cadence_ms=data.get("cadence_ms", 500),
                    brain_interval_ms=data.get("brain_interval_ms", 600000),
                    max_duration_ms=data.get("max_duration_ms", 10800000),
                    api_key=data.get("api_key", ""), vision_model=data.get("vision_model", "qwen/qwen3.8-flash"),
                    ollama_base=data.get("ollama_base", "http://localhost:11434"),
                    ollama_model=data.get("ollama_model", "AtomicChat/Inkling-2-Mini-Uncensored-GGUF")
                )
                # restore state
                agent.state.status = AgentStatus(data.get("status", "pending"))
                agent.state.stage_instruction = data.get("stage_instruction", "Initialize")
                agent.state.task_memory = data.get("task_memory", "")
                agent.state.local_reasoning = data.get("local_reasoning", "")
                agent.state.total_actions = data.get("total_actions", 0)
                agent.state.successful_actions = data.get("successful_actions", 0)
                agent.state.failed_actions = data.get("failed_actions", 0)
                agent.state.error_count = data.get("error_count", 0)
                agent.state.last_error = data.get("last_error")
                agent.state.last_screenshot = data.get("last_screenshot")
                agent.state.last_policy_response = data.get("last_policy_response")
                agent.state.last_brain_response = data.get("last_brain_response")
                if data.get("created_at"): agent.state.created_at = data["created_at"]
                if data.get("updated_at"): agent.state.updated_at = data["updated_at"]

                agent.on_state_change = lambda s, a=agent: self._save_agent_state(a)
                agent.on_log = lambda lvl, msg, a=agent: self._log_agent(a.task_id, lvl, msg)
                with self.agents_lock:
                    self.agents[tid] = agent
            except Exception as e:
                logger.error(f"Failed to load agent from {agent_file}: {e}")

    def _save_agent_state(self, agent: ZetaAgent):
            agent_file = self.store_dir / f"zeta_agent_{agent.task_id}.json"
            data = {
                "task_id": agent.task_id, "task_name": agent.task_name,
                "device_serial": agent.device_serial, "game_package": agent.game_package,
                "objective": agent.objective, "policy_api_url": agent.policy_api_url,
                "policy_model": agent.policy_model, "brain_api_url": agent.brain_api_url,
                "brain_model": agent.brain_model, "vision_model": agent.vision_model,
                "ollama_base": agent.ollama_base, "ollama_model": agent.ollama_model,
                "cadence_ms": agent.cadence_ms, "brain_interval_ms": agent.brain_interval_ms,
                "max_duration_ms": agent.max_duration_ms, "api_key": agent.api_key,
                "status": agent.state.status.value, "stage_instruction": agent.state.stage_instruction,
                "task_memory": agent.state.task_memory, "local_reasoning": agent.state.local_reasoning,
                "total_actions": agent.state.total_actions, "successful_actions": agent.state.successful_actions,
                "failed_actions": agent.state.failed_actions, "error_count": agent.state.error_count,
                "last_error": agent.state.last_error, "last_screenshot": agent.state.last_screenshot,
                "last_policy_response": agent.state.last_policy_response,
                "last_brain_response": agent.state.last_brain_response,
                "created_at": agent.state.created_at, "updated_at": datetime.now(timezone.utc).isoformat(),
            }
            agent_file.write_text(json.dumps(data, indent=2))

    def _log_agent(self, task_id: str, level: str, msg: str):
        logger.log(getattr(logging, level.upper(), logging.INFO), f"[{task_id}] {msg}")

    def create_agent(self, task_name: str, device_serial: str, game_package: str, objective: str,
                             policy_api_url: str, policy_model: str, brain_api_url: str, brain_model: str,
                             cadence_ms: int = 500, brain_interval_ms: int = 600000,
                             max_duration_ms: int = 10800000, api_key: str = "",
                             vision_model: str = "qwen/qwen3.8-flash", ollama_base: str = "http://localhost:11434",
                             ollama_model: str = "AtomicChat/Inkling-2-Mini-Uncensored-GGUF") -> ZetaAgent:
                task_id = uuid.uuid4().hex[:16]
                agent = ZetaAgent(task_id=task_id, task_name=task_name, device_serial=device_serial,
                                  game_package=game_package, objective=objective,
                                  policy_api_url=policy_api_url, policy_model=policy_model,
                                  brain_api_url=brain_api_url, brain_model=brain_model,
                                  cadence_ms=cadence_ms, brain_interval_ms=brain_interval_ms,
                                  max_duration_ms=max_duration_ms, api_key=api_key, vision_model=vision_model,
                                  ollama_base=ollama_base, ollama_model=ollama_model)
                agent.on_state_change = lambda s, a=agent: self._save_agent_state(a)
                agent.on_log = lambda lvl, msg, a=agent: self._log_agent(a.task_id, lvl, msg)
                with self.agents_lock:
                    self.agents[task_id] = agent
                    self._save_agent_state(agent)
                return agent

    def get_agent(self, task_id: str) -> Optional[ZetaAgent]:
        with self.agents_lock:
            return self.agents.get(task_id)

    def list_agents(self) -> List[Dict]:
        with self.agents_lock:
            return [a.get_status() for a in self.agents.values()]

    def update_agent(self, task_id: str, updates: Dict[str, Any]) -> bool:
        with self.agents_lock:
            agent = self.agents.get(task_id)
        if not agent:
            return False
        if agent.state.status == AgentStatus.RUNNING:
            return False
        allowed = ["task_name", "device_serial", "game_package", "objective",
                   "policy_api_url", "policy_model", "brain_api_url", "brain_model",
                   "vision_model", "cadence_ms", "brain_interval_ms", "max_duration_ms"]
        for k, v in updates.items():
            if k in allowed:
                setattr(agent, k, v)
                if hasattr(agent.state, k):
                    agent.state.__dict__[k] = v
        self._save_agent_state(agent)
        return True

    def start_agent(self, task_id: str) -> bool:
        agent = self.get_agent(task_id)
        if not agent:
            return False
        self._ensure_loop()
        future = asyncio.run_coroutine_threadsafe(agent.start(), self._event_loop)
        return future.result(timeout=30)

    def pause_agent(self, task_id: str) -> bool:
        agent = self.get_agent(task_id)
        if not agent:
            return False
        return agent.pause()

    def resume_agent(self, task_id: str) -> bool:
        agent = self.get_agent(task_id)
        if not agent:
            return False
        return agent.resume()

    def stop_agent(self, task_id: str) -> bool:
        agent = self.get_agent(task_id)
        if not agent:
            return False
        # DO NOT pop from memory — keep for PATCH/update
        return agent.stop()

    def add_directive(self, task_id: str, text: str) -> int:
        agent = self.get_agent(task_id)
        if not agent:
            return 0
        return agent.add_directive(text)