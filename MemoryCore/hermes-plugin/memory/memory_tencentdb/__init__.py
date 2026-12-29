"""memory-tencentdb Memory Provider — MemoryProvider interface for Hermes.

Four-layer memory system (L0 conversation, L1 extraction, L2 scene blocks,
L3 persona synthesis) accessed via local Node.js Gateway sidecar.

The Gateway runs the memory-tencentdb Core engine (the same engine used by
the OpenClaw plugin) as an HTTP service. This provider translates Hermes
lifecycle events into Gateway API calls.

v3 migration: data-plane calls now use /v3/* endpoints with
team_id / agent_id / user_id tenancy isolation.

Config via environment variables:
  MEMORY_TENCENTDB_GATEWAY_HOST — Gateway host (default: 127.0.0.1)
  MEMORY_TENCENTDB_GATEWAY_PORT — Gateway port (default: 8420)
  MEMORY_TENCENTDB_GATEWAY_CMD  — Command to start the Gateway (optional; if
                                  unset, the provider auto-discovers
                                  ``src/gateway/server.ts`` next to the plugin
                                  checkout or under ``$HOME``)

The on-disk data directory (L0~L3 storage) is owned by the Gateway, not by
this provider. Point the Gateway at a custom location with ``TDAI_DATA_DIR``
(read directly by ``src/gateway/config.ts``); otherwise it falls back to
``~/.memory-tencentdb/memory-tdai`` (with legacy fallback to ``~/memory-tdai``
if it still exists). This provider no longer carries its own data-dir default
or env var — a single source of truth prevents the two layers from drifting
apart.
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Literal, Optional

from agent.memory_provider import MemoryProvider

from .client import MemoryTencentdbSdkClient
from .supervisor import GatewaySupervisor

logger = logging.getLogger(__name__)

# Circuit breaker: after N consecutive failures, pause API calls
_BREAKER_THRESHOLD = 5
_BREAKER_COOLDOWN_SECS = 60

# Gateway resurrect throttle: minimum seconds between two consecutive
# ensure_running() attempts triggered by in-flight request failures.
# Chosen smaller than _BREAKER_COOLDOWN_SECS so we can try to revive the
# Gateway *within* a breaker-open window (otherwise the breaker would mask
# the outage for a full minute before we'd even attempt recovery).
# Chosen larger than supervisor's HEALTH_CHECK_MAX_WAIT (30s) so a failed
# revive never overlaps with the next attempt.
_RECOVER_COOLDOWN_SECS = 15

# Background sync thread limits.
# _MAX_INFLIGHT_SYNCS caps concurrent capture threads: once reached we wait
# on the oldest one with _SYNC_JOIN_TIMEOUT_SECS before spawning a new one,
# so a hung Gateway can't cause unbounded thread growth.
_MAX_INFLIGHT_SYNCS = 4
_SYNC_JOIN_TIMEOUT_SECS = 5.0
# _SHUTDOWN_JOIN_TIMEOUT_SECS bounds how long shutdown will wait on *each*
# still-alive sync thread. Kept per-thread rather than global because one
# stuck thread shouldn't starve the rest.
_SHUTDOWN_JOIN_TIMEOUT_SECS = 5.0

# Watchdog: a daemon thread that periodically inspects the Gateway and
# resurrects it on death.
_WATCHDOG_INTERVAL_SECS = 10.0
_WATCHDOG_SHUTDOWN_TIMEOUT_SECS = 2.0

# Gateway networking defaults (kept here so is_available/initialize stay in sync)
_DEFAULT_GATEWAY_HOST = "127.0.0.1"
_DEFAULT_GATEWAY_PORT = 8420

# Default tenancy IDs for v3 isolation.
_DEFAULT_TEAM_ID = "default"
_DEFAULT_AGENT_ID = "default"
_DEFAULT_USER_ID = "default"

# Valid uid shape after normalization. Must stay in lockstep with the
# Gateway's ``normalizeUserId`` (MemoryCore/src/utils/user-id.ts):
# lowercase(ascii-trim(raw)) fully matched against ^[a-z0-9_-]{1,64}$,
# else the id is invalid.
_USER_ID_PATTERN = re.compile(r"^[a-z0-9_-]{1,64}$")

# Leading/trailing ASCII whitespace only — NOT ``str.strip()`` without
# arguments, which also strips Unicode whitespace (U+FEFF, U+00A0, …) and
# would accept ids the Gateway's ASCII-only trim rejects.
_ASCII_WHITESPACE = " \t\r\n\f\v"


def _normalize_user_id(raw: Any) -> Optional[str]:
    """Normalize a raw user id with the Gateway's exact semantics.

    Mirrors ``normalizeUserId`` (MemoryCore/src/utils/user-id.ts) so both
    sides accept and reject the same ids: ``lowercase(ascii-trim(raw))`` must
    match ``^[a-z0-9_-]{1,64}$`` in full. Lowercase only — characters are
    NEVER stripped (fail-closed): ``"Walnut.Li"`` is rejected outright instead
    of being silently mapped onto ``"walnutli"`` (which would cross-contaminate
    two different users' stores). Returns ``None`` for non-strings and for
    values that do not match — callers treat ``None`` as "no identity".
    """
    if not isinstance(raw, str):
        return None
    uid = raw.strip(_ASCII_WHITESPACE).lower()
    if not _USER_ID_PATTERN.fullmatch(uid):
        return None
    return uid


# ---------------------------------------------------------------------------
# Prefetch shaping (2026-12-06 cron recall study): the generated L3 persona
# inlines every scene block body under its "Scene Navigation" heading (~10.5k
# of the live owner persona's 12.1k chars) — pure duplication at injection
# time, since <scene-navigation> already lists the scenes and the ONE body the
# query points at is re-injected separately as <scene-block>. The doctrine
# above the heading is kept.
# ---------------------------------------------------------------------------

_PERSONA_MAX_CHARS = 6000
_SCENE_HINT_MAX_CHARS = 4500
# Scene-gate evolution: the bar started as "≥2 shared character bigrams" and was
# raised to 3 by owner ruling D4 option B (2026-12-08) — everyday-word pairings
# ("缺书"+"补搜", "平台"+"简报") still cleared a bare set-intersection count and
# inlined an operations scene block into random human turns. Owner project D-C
# (2026-12-09) rebuilt the semantics: a bare 4-char compound ("师训平台",
# "每日简报", "缺书监控") is 3 bigrams by construction, so counting bigrams from
# anywhere in the query can never reject it. The gate now requires the shared
# bigrams to come from ≥2 DIFFERENT query fragments (whitespace/punctuation
# bounded mentions), with a whole-title exception for a single fragment quoting
# ≥half of a long scene name ("查缺书监控补搜策略" typed as one run).
_SCENE_HINT_MIN_FRAGMENTS = 2
_SCENE_TITLE_QUOTE_RATIO = 0.5
_SCENE_TITLE_QUOTE_MIN_CHARS = 8

_SCENE_NAV_HEADING_RE = re.compile(r"(?m)^#{1,6}[ \t]*[^\n]*Scene[ \t]*Navigation[^\n]*$")
_ANY_H1_H2_RE = re.compile(r"(?m)^#{1,2}[ \t]")


def compress_persona(text: str) -> str:
    """Injection view of an L3 persona: doctrine kept, inlined scene index dropped.

    Cut from the "Scene Navigation" heading to the next same-or-higher-level
    heading (the scene sections are ``###`` under an ``##`` index; anything
    after the index at ``#``/``##`` level survives). A persona without the
    heading only gets the length cap. Non-string input (a degraded/mocked
    response) compresses to empty — callers skip an empty core.
    """
    if not isinstance(text, str) or not text:
        return ""
    m = _SCENE_NAV_HEADING_RE.search(text)
    if m:
        rest = text[m.end():]
        nxt = _ANY_H1_H2_RE.search(rest)
        text = (text[:m.start()].rstrip() + ("\n\n" + rest[nxt.start():].strip() if nxt else "")).strip()
    if len(text) > _PERSONA_MAX_CHARS:
        text = text[:_PERSONA_MAX_CHARS].rstrip() + "\n\n[…persona trimmed to the injection budget]"
    return text


def _clean_scene_name(s: str) -> str:
    """Scene-name cleaning shared by bigram extraction and the title-quote guard.

    Strip the ``.md`` suffix FIRST (review M-7): folding m/d into the separator
    class deleted those letters everywhere, mangling e.g. "meds.md" → "es".
    """
    base = re.sub(r"\.md$", "", (s or "").strip())
    return re.sub(r"[\s\-./_]+", "", base)


def _scene_bigrams(s: str) -> set:
    """Character bigrams of a scene name / query, ignoring separators and extension."""
    cleaned = _clean_scene_name(s)
    return {cleaned[i:i + 2] for i in range(len(cleaned) - 1)} if len(cleaned) >= 2 else set()


# One fragment = one "mention": bounded by whitespace and punctuation (CJK
# punctuation plus the full ASCII set — the splitter must agree with
# ``_clean_scene_name``'s ``[\s\-./_]+``: "缺书-补搜" / "缺书/补搜" are two
# mentions, same as "缺书 补搜"; a contiguous run still counts once no matter
# how many scene-name bigrams it contains (D-C fragment semantics).
_FRAGMENT_SPLIT_RE = re.compile(
    r"[\s，。、,.！!？?；;：:（）()【】\[\]{}<>《》“”‘’\"'…—·\-/\\|~#%@+=*\^_$&\x60\n\r]+")


def _query_fragments(query: str) -> List[str]:
    return [f for f in _FRAGMENT_SPLIT_RE.split((query or "").strip()) if f]


def _scene_match_score(fragments: List[str], name_bigrams: set) -> tuple:
    """(how many distinct fragments contain ≥1 scene-name bigram,
    best single-fragment coverage of the scene name's bigrams)."""
    frag_hits = 0
    best_cov = 0.0
    total = max(len(name_bigrams), 1)
    for frag in fragments:
        fb = _scene_bigrams(frag)
        if not fb:
            continue
        matched = len(fb & name_bigrams)
        if matched:
            frag_hits += 1
            best_cov = max(best_cov, matched / total)
    return frag_hits, best_cov


def pick_scene_for_query(query: str, scene_paths: List[str]) -> Optional[str]:
    """The scene block the query actually points at, under the D-C (2026-12-09)
    fragment semantics. A name qualifies when either:

    - the shared bigrams come from ≥ ``_SCENE_HINT_MIN_FRAGMENTS`` different
      query fragments — two separate mentions; a bare compound word like
      "师训平台" is one fragment and never qualifies, or
    - a single fragment quotes ≥ ``_SCENE_TITLE_QUOTE_RATIO`` of a scene name
      at least ``_SCENE_TITLE_QUOTE_MIN_CHARS`` long — the whole title typed
      as one run ("查缺书监控补搜策略").

    Returns ``None`` when nothing qualifies — the common case for human asks
    that have nothing to do with any cataloged scene. Ties keep the earliest
    scene (strict-improvement comparison).
    """
    fragments = _query_fragments(query)
    if not fragments:
        return None
    best: Optional[str] = None
    best_key = (0, 0, 0.0)
    for path in scene_paths or []:
        name_bigrams = _scene_bigrams(path)
        if not name_bigrams:
            continue
        frag_hits, cov = _scene_match_score(fragments, name_bigrams)
        qualified = frag_hits >= _SCENE_HINT_MIN_FRAGMENTS or (
            frag_hits >= 1
            and len(_clean_scene_name(path)) >= _SCENE_TITLE_QUOTE_MIN_CHARS
            and cov >= _SCENE_TITLE_QUOTE_RATIO)
        if not qualified:
            continue
        key = (1, frag_hits, cov)
        if key > best_key:
            best, best_key = path, key
    return best


def _resolve_gateway_port(default: int = _DEFAULT_GATEWAY_PORT) -> int:
    """Resolve MEMORY_TENCENTDB_GATEWAY_PORT with validation."""
    raw = os.environ.get("MEMORY_TENCENTDB_GATEWAY_PORT")
    if raw is None or not raw.strip():
        return default
    try:
        port = int(raw.strip())
    except ValueError:
        logger.warning(
            "Invalid MEMORY_TENCENTDB_GATEWAY_PORT=%r (not an integer); "
            "falling back to default %d.",
            raw, default,
        )
        return default
    if not (1 <= port <= 65535):
        logger.warning(
            "MEMORY_TENCENTDB_GATEWAY_PORT=%d is out of range (1..65535); "
            "falling back to default %d.",
            port, default,
        )
        return default
    return port


def _resolve_gateway_host(default: str = _DEFAULT_GATEWAY_HOST) -> str:
    """Resolve MEMORY_TENCENTDB_GATEWAY_HOST, trimming whitespace."""
    raw = os.environ.get("MEMORY_TENCENTDB_GATEWAY_HOST")
    if raw is None:
        return default
    host = raw.strip()
    return host or default


_GATEWAY_API_KEY_VARS = ("MEMORY_TENCENTDB_GATEWAY_API_KEY", "TDAI_GATEWAY_API_KEY")

_DOTENV_HELPER_TIMEOUT_S = 3.0

_DotenvLookupOutcome = Literal["ok", "error", "timeout"]


def _dotenv_lookup_bounded(get_env_prefer_dotenv, var: str) -> tuple[_DotenvLookupOutcome, Any]:
    """Run one credential-pool lookup under a hard timeout.

    Returns ``("ok", value)``, ``("error", exception)`` or ``("timeout", None)``.
    The worker is a daemon thread: on timeout it is abandoned (the underlying
    call, if it ever completes, writes into a dict nobody reads) and the
    resolver degrades instead of blocking registration.
    """
    outcome: Dict[str, Any] = {}

    def _run() -> None:
        # BaseException, not Exception: in an isolated daemon worker even a
        # SystemExit/KeyboardInterrupt must land in the outcome dict instead
        # of escaping to threading.excepthook and spraying a stderr
        # traceback. The caller logs the class name only, so this stays
        # inside the no-credential-material-in-logs contract.
        try:
            outcome["value"] = get_env_prefer_dotenv(var).strip()
        except BaseException as exc:  # noqa: BLE001 — isolated on purpose
            outcome["error"] = exc

    worker = threading.Thread(target=_run, daemon=True)
    worker.start()
    worker.join(_DOTENV_HELPER_TIMEOUT_S)
    if worker.is_alive():
        return "timeout", None
    if "error" in outcome:
        return "error", outcome["error"]
    return "ok", outcome.get("value", "")


def _resolve_gateway_api_key() -> Optional[str]:
    """Read the optional Gateway Bearer token from the environment or the
    Hermes ``.env`` (profile-aware ``<hermes_home>/.env``).

    Looks at ``MEMORY_TENCENTDB_GATEWAY_API_KEY`` (Hermes-namespaced) first;
    falls back to ``TDAI_GATEWAY_API_KEY`` so an operator who already wired
    up the Gateway-side env var does not have to set two names. Returns
    ``None`` when neither source yields a value. Whitespace-only values are
    treated as unset to guard against shells that quote ``\\n`` into env
    vars.

    Service processes (launchd, systemd) never inherit shell exports, so the
    operator's ``.env`` — the canonical Hermes secret store, resolved
    profile-aware via ``get_env_prefer_dotenv`` (``<hermes_home>/.env``) — is
    consulted as a fallback once neither variable is present in the process
    environment. That helper reads the dotenv file and the 1Password secret
    scope (secret_scope itself may fall back to ``os.environ`` when no
    multiplex scope is active), making it a complement to the loop above
    rather than a duplicate. A helper failure on one variable is logged
    (exception class name and variable name only — never the message or
    traceback, which could embed credential material) and skipped; the
    credential-pool import is contained the same way. This resolver never
    raises, so it cannot break provider registration where ``is_available``
    must never throw.

    Rotation caveat: the environment loop wins whenever a value is present,
    so a long-lived process keeps using the key it loaded at startup even
    after every ``.env`` copy has been updated — the dotenv fallback only
    covers processes that never had the key. Rotating the key therefore
    means updating all ``.env`` copies AND restarting the gateway (or
    otherwise reloading the process environment).

    Important: this is purely the **client-side** secret. Whether the
    Gateway actually enforces a Bearer check is decided on the Gateway
    side (its own ``TDAI_GATEWAY_API_KEY`` / ``server.apiKey``); the
    plugin does not propagate this value across to the spawned Gateway.
    The operator must configure the same secret on both ends if they
    want auth enforcement.

    (Restored 2026-11-26: the 9-22 layout port rewrote this resolver to
    env-only and silently dropped the 09-16 401-campaign defenses — dotenv
    fallback, per-variable isolation, sanitized logging, timeout bound.
    The dropped tests came back with it; see test_gateway_api_key.py.)
    """
    for var in _GATEWAY_API_KEY_VARS:
        raw = os.environ.get(var)
        if raw is None:
            continue
        value = raw.strip()
        if value:
            return value
    try:
        from agent.credential_pool import get_env_prefer_dotenv
    except Exception as exc:
        # Stub/partial checkouts don't ship the credential pool (ImportError)
        # and a broken checkout can fail with anything else — either way the
        # dotenv fallback is silently unavailable and legacy env-only
        # behaviour applies. Class name only: never the message/traceback.
        logger.debug(
            "credential pool import failed (%s); no dotenv fallback",
            type(exc).__name__,
        )
        return None
    for var in _GATEWAY_API_KEY_VARS:
        outcome, payload = _dotenv_lookup_bounded(get_env_prefer_dotenv, var)
        if outcome == "error":
            # Per-variable isolation: a misbehaving helper degrades to the
            # next variable instead of escaping into provider registration.
            # Only the exception class name and the variable name are logged
            # — never the message or traceback, because helper exception
            # text is operator-adjacent data and may embed credential
            # material. warning (not debug) keeps the failure visible for
            # attribution when the client later sends no/failed Bearer auth.
            logger.warning(
                "dotenv fallback lookup failed for %s (%s)",
                var,
                type(payload).__name__,
            )
            continue
        if outcome == "timeout":
            logger.warning(
                "dotenv fallback lookup timed out for %s (>%.0fs); skipping this variable",
                var,
                _DOTENV_HELPER_TIMEOUT_S,
            )
            continue
        if payload:
            return payload
    return None


# Candidate locations searched by _discover_gateway_cmd() when the user has not
# set MEMORY_TENCENTDB_GATEWAY_CMD. Order matters: in-tree checkout (next to
# this file) wins over ad-hoc clones in ``$HOME``.
_GATEWAY_DISCOVERY_RELATIVE_PATHS = (
    Path("src") / "gateway" / "server.ts",
)
_GATEWAY_DISCOVERY_HOME_PATHS = (
    Path(".memory-tencentdb") / "tdai-memory-openclaw-plugin" / "src" / "gateway" / "server.ts",
    Path("tdai-memory-openclaw-plugin") / "src" / "gateway" / "server.ts",
    Path(".hermes") / "plugins" / "tdai-memory-openclaw-plugin" / "src" / "gateway" / "server.ts",
)


def _discover_gateway_cmd() -> Optional[str]:
    """Best-effort fallback to locate the Node Gateway entry point."""
    import shlex

    here = Path(__file__).resolve()
    plugin_root_candidates: List[Path] = []
    try:
        plugin_root_candidates.append(here.parents[3])
    except IndexError:
        pass

    home_raw = os.environ.get("HOME") or os.environ.get("USERPROFILE")
    home = Path(home_raw) if home_raw else None

    searched: List[Path] = []
    for root in plugin_root_candidates:
        for rel in _GATEWAY_DISCOVERY_RELATIVE_PATHS:
            searched.append(root / rel)
    if home is not None:
        for rel in _GATEWAY_DISCOVERY_HOME_PATHS:
            searched.append(home / rel)

    for candidate in searched:
        try:
            if candidate.is_file():
                plugin_root = candidate.parents[2]
                logger.info(
                    "memory-tencentdb Gateway command auto-discovered: %s "
                    "(override with MEMORY_TENCENTDB_GATEWAY_CMD)",
                    candidate,
                )
                inner = (
                    f"cd {shlex.quote(str(plugin_root))} && "
                    "exec pnpm exec tsx src/gateway/server.ts"
                )
                return f"sh -c {shlex.quote(inner)}"
        except OSError:
            continue

    logger.debug(
        "memory-tencentdb Gateway auto-discovery found no server.ts under: %s",
        ", ".join(str(p) for p in searched) or "<no candidates>",
    )
    return None


# Search tool limit bounds (shared by memory_search and conversation_search).
_DEFAULT_SEARCH_LIMIT = 5
_MAX_SEARCH_LIMIT = 20


def _coerce_limit(
    raw: Any,
    *,
    default: int = _DEFAULT_SEARCH_LIMIT,
    maximum: int = _MAX_SEARCH_LIMIT,
) -> int:
    """Coerce a tool-call ``limit`` arg into a valid int in ``[1, maximum]``."""
    if raw is None or raw == "":
        return default
    if isinstance(raw, bool):
        logger.warning(
            "memory-tencentdb: ignoring non-numeric limit=%r (bool); "
            "falling back to default %d.",
            raw, default,
        )
        return default
    try:
        value = int(float(raw))
    except (TypeError, ValueError):
        logger.warning(
            "memory-tencentdb: ignoring invalid limit=%r (not numeric); "
            "falling back to default %d.",
            raw, default,
        )
        return default
    if value < 1:
        return 1
    if value > maximum:
        return maximum
    return value


# ---------------------------------------------------------------------------
# Tool schemas
# ---------------------------------------------------------------------------

MEMORY_SEARCH_SCHEMA = {
    "name": "memory_tencentdb_memory_search",
    "description": (
        "Search through the user's long-term memories. Use this when you need to "
        "recall specific information about the user's preferences, past events, "
        "instructions, or context from previous conversations. Returns relevant "
        "memory records ranked by relevance."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "query": {
                "type": "string",
                "description": "Search query describing what you want to recall about the user.",
            },
            "limit": {
                "type": "integer",
                "description": "Maximum number of results to return (default: 5, max: 20).",
            },
            "type": {
                "type": "string",
                "enum": ["persona", "episodic", "instruction"],
                "description": "Optional filter by memory type.",
            },
        },
        "required": ["query"],
    },
}

CONVERSATION_SEARCH_SCHEMA = {
    "name": "memory_tencentdb_conversation_search",
    "description": (
        "Search through past conversation history (raw dialogue records). "
        "Use when memory_tencentdb_memory_search doesn't have the information "
        "you need, or when you want to find specific past conversations or "
        "exact words the user said before."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "query": {
                "type": "string",
                "description": "Search query describing what conversation content you want to find.",
            },
            "limit": {
                "type": "integer",
                "description": "Maximum number of messages to return (default: 5, max: 20).",
            },
        },
        "required": ["query"],
    },
}

READ_SCENE_SCHEMA = {
    "name": "memory_tencentdb_read_scene",
    "description": (
        "Read a scene block's full content by its name. "
        "Use when you see a scene listed in the available scenes and want to "
        "retrieve detailed information from that scene."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "scene_id": {
                "type": "string",
                "description": "Scene file name (e.g. 'travel-plan.md' or 'travel-plan').",
            },
        },
        "required": ["scene_id"],
    },
}


# ---------------------------------------------------------------------------
# MemoryProvider implementation
# ---------------------------------------------------------------------------

class MemoryTencentdbProvider(MemoryProvider):
    """memory-tencentdb four-layer memory via local Gateway sidecar."""

    def __init__(self):
        self._supervisor: Optional[GatewaySupervisor] = None
        self._client: Optional[MemoryTencentdbSdkClient] = None
        self._session_id = ""
        self._user_id = _DEFAULT_USER_ID
        self._team_id = _DEFAULT_TEAM_ID
        self._agent_id = _DEFAULT_AGENT_ID
        # Per-turn identity (multi-user attribution chain, step 2). Updated by
        # ``on_turn_start``; ``None`` means "no per-turn identity this turn".
        self._current_user: Optional[str] = None
        self._gateway_available = False
        self._initialized = False

        # Background sync threads.
        self._sync_lock = threading.Lock()
        self._active_syncs: List[threading.Thread] = []

        # Circuit breaker
        self._consecutive_failures = 0
        self._breaker_open_until = 0.0

        # Gateway auto-resurrect state.
        self._recover_lock = threading.Lock()
        self._last_recover_attempt = float("-inf")

        # Watchdog state.
        self._watchdog_thread: Optional[threading.Thread] = None
        self._watchdog_stop = threading.Event()

    # -- Properties -----------------------------------------------------------

    @property
    def name(self) -> str:
        return "memory_tencentdb"

    # -- Circuit breaker ------------------------------------------------------

    def _is_breaker_open(self) -> bool:
        if self._consecutive_failures < _BREAKER_THRESHOLD:
            return False
        if time.monotonic() >= self._breaker_open_until:
            self._consecutive_failures = 0
            return False
        return True

    def _record_success(self):
        self._consecutive_failures = 0

    def _record_failure(self):
        self._consecutive_failures += 1
        if self._consecutive_failures >= _BREAKER_THRESHOLD:
            self._breaker_open_until = time.monotonic() + _BREAKER_COOLDOWN_SECS
            logger.warning(
                "memory-tencentdb circuit breaker tripped after %d failures. Pausing for %ds.",
                self._consecutive_failures, _BREAKER_COOLDOWN_SECS,
            )

    # -- Gateway auto-resurrect ----------------------------------------------

    def _try_recover_gateway(self, *, bypass_cooldown: bool = False) -> bool:
        """Best-effort: re-probe and, if needed, re-launch the Gateway."""
        supervisor = self._supervisor
        if supervisor is None:
            return False

        if not bypass_cooldown:
            now = time.monotonic()
            if now - self._last_recover_attempt < _RECOVER_COOLDOWN_SECS:
                return False

        if not self._recover_lock.acquire(blocking=False):
            return False

        try:
            supervisor = self._supervisor
            if supervisor is None:
                return False

            if not bypass_cooldown:
                now = time.monotonic()
                if now - self._last_recover_attempt < _RECOVER_COOLDOWN_SECS:
                    return False

            if supervisor.is_running():
                logger.info(
                    "memory-tencentdb Gateway is reachable again; restoring provider state."
                )
                ok = True
            else:
                logger.warning(
                    "memory-tencentdb Gateway appears down; attempting to resurrect."
                )
                ok = supervisor.ensure_running()

            self._last_recover_attempt = time.monotonic()

            if ok:
                self._client = supervisor.client
                self._gateway_available = True
                self._consecutive_failures = 0
                self._breaker_open_until = 0.0
                logger.info("memory-tencentdb Gateway recovery succeeded.")
                return True

            logger.warning(
                "memory-tencentdb Gateway recovery failed; will retry no sooner than %ds.",
                _RECOVER_COOLDOWN_SECS,
            )
            return False
        except Exception as e:
            self._last_recover_attempt = time.monotonic()
            logger.warning("memory-tencentdb Gateway recovery raised: %s", e)
            return False
        finally:
            self._recover_lock.release()

    # -- Watchdog & lazy probe -----------------------------------------------

    def _ensure_alive_for_request(self) -> bool:
        """Lazy probe used by the request short-circuit guards."""
        if self._gateway_available:
            return True
        if self._is_breaker_open():
            return False
        self._try_recover_gateway()
        return self._gateway_available

    def _start_watchdog(self) -> None:
        """Start the background watchdog thread (idempotent)."""
        if self._watchdog_thread is not None and self._watchdog_thread.is_alive():
            return
        self._watchdog_stop.clear()
        thread = threading.Thread(
            target=self._watchdog_loop,
            daemon=True,
            name="memory-tencentdb-watchdog",
        )
        self._watchdog_thread = thread
        thread.start()

    def _watchdog_loop(self) -> None:
        """Periodically verify Gateway health and resurrect on death."""
        logger.debug(
            "memory-tencentdb watchdog started (interval=%.1fs)",
            _WATCHDOG_INTERVAL_SECS,
        )
        while not self._watchdog_stop.wait(timeout=_WATCHDOG_INTERVAL_SECS):
            try:
                supervisor = self._supervisor
                if supervisor is None:
                    break

                if self._gateway_available and supervisor.is_process_alive():
                    continue

                healthy = False
                try:
                    healthy = supervisor.is_running()
                except Exception as e:
                    logger.debug(
                        "memory-tencentdb watchdog health probe raised: %s", e,
                    )

                if healthy:
                    if not self._gateway_available:
                        logger.info(
                            "memory-tencentdb watchdog: Gateway is reachable; "
                            "restoring provider state."
                        )
                        self._client = supervisor.client
                        self._gateway_available = True
                        self._consecutive_failures = 0
                        self._breaker_open_until = 0.0
                    continue

                logger.warning(
                    "memory-tencentdb watchdog: Gateway unreachable; "
                    "attempting to resurrect."
                )
                self._try_recover_gateway(bypass_cooldown=True)
            except Exception as e:
                logger.warning(
                    "memory-tencentdb watchdog iteration raised (continuing): %s", e,
                )

        logger.debug("memory-tencentdb watchdog exiting")

    def _stop_watchdog(self) -> None:
        """Signal the watchdog to exit and join briefly. Safe if not started."""
        self._watchdog_stop.set()
        thread = self._watchdog_thread
        self._watchdog_thread = None
        if thread is None:
            return
        thread.join(timeout=_WATCHDOG_SHUTDOWN_TIMEOUT_SECS)
        if thread.is_alive():
            logger.debug(
                "memory-tencentdb watchdog did not exit within %.1fs; "
                "abandoning (daemon).",
                _WATCHDOG_SHUTDOWN_TIMEOUT_SECS,
            )

    # -- Core lifecycle -------------------------------------------------------

    def is_available(self) -> bool:
        """Check if the Gateway is configured or already running."""
        if os.environ.get("MEMORY_TENCENTDB_GATEWAY_CMD"):
            return True
        if os.environ.get("MEMORY_TENCENTDB_GATEWAY_PORT"):
            return True
        host = _resolve_gateway_host()
        port = _resolve_gateway_port()
        api_key = _resolve_gateway_api_key()
        client = MemoryTencentdbSdkClient(
            base_url=f"http://{host}:{port}",
            timeout=2,
            api_key=api_key,
            service_id="default",
        )
        try:
            result = client.health(timeout=2)
            return result.get("status") in ("ok", "degraded")
        except Exception:
            return False

    def initialize(self, session_id: str, **kwargs) -> None:
        """Start or connect to the Gateway sidecar.

        v3: accepts team_id, agent_id, user_id for tenancy isolation.
        All default to "default".
        """
        self._session_id = session_id
        self._user_id = kwargs.get("user_id", _DEFAULT_USER_ID)
        self._team_id = kwargs.get("team_id", _DEFAULT_TEAM_ID)
        self._agent_id = kwargs.get("agent_id", _DEFAULT_AGENT_ID)

        host = _resolve_gateway_host()
        port = _resolve_gateway_port()
        gateway_cmd = os.environ.get("MEMORY_TENCENTDB_GATEWAY_CMD") or _discover_gateway_cmd()
        api_key = _resolve_gateway_api_key()

        self._supervisor = GatewaySupervisor(
            host=host,
            port=port,
            gateway_cmd=gateway_cmd,
            api_key=api_key,
        )

        self._initialized = True

        def _background_start():
            try:
                available = self._supervisor.ensure_running()
                if available:
                    self._client = self._supervisor.client
                    self._gateway_available = True
                    logger.info(
                        "memory-tencentdb Gateway ready (background start, %s:%d)",
                        host, port,
                    )
                else:
                    logger.warning(
                        "memory-tencentdb Gateway not available after background start. "
                        "Memory features will be disabled until the Gateway is reachable."
                    )
            except Exception as e:
                logger.warning(
                    "memory-tencentdb background Gateway start failed (non-fatal): %s", e
                )

        if self._supervisor.is_running():
            self._client = self._supervisor.client
            self._gateway_available = True
            logger.info(
                "memory-tencentdb Gateway already running (%s:%d)",
                host, port,
            )
        else:
            t = threading.Thread(
                target=_background_start, daemon=True,
                name="tdai-gateway-init",
            )
            t.start()

        self._start_watchdog()

    def system_prompt_block(self) -> str:
        if not self._gateway_available:
            return ""
        return (
            "# memory-tencentdb Memory\n"
            f"Active. Team: {self._team_id}, Agent: {self._agent_id}, User: {self._user_id}.\n"
            "Four-layer memory system (L0→L1→L2→L3) with automatic conversation "
            "capture, structured memory extraction, scene blocks, and persona synthesis.\n"
            "Use memory_tencentdb_memory_search to find specific memories, "
            "memory_tencentdb_conversation_search to search raw conversation history, "
            "memory_tencentdb_read_scene to read detailed scene content."
        )

    def _effective_user_id(self) -> Optional[str]:
        """Current read-path identity: per-turn user, else the static fallback.

        Multi-user attribution chain: (1) ``sync_turn``'s ``turn_author.id``
        snapshot for captures, (2) ``on_turn_start``-recorded
        ``_current_user`` for recall/search, (3) the static
        ``initialize(user_id=...)`` session owner. Returns ``None`` when
        neither is set, which callers must translate to "omit / default".
        """
        return self._current_user or self._user_id or None

    def on_turn_start(
        self,
        turn_count: int,
        query: str,
        author_id: Optional[str] = None,
        author_name: Optional[str] = None,
        author_is_bot: bool = False,
    ) -> None:
        """Record the per-turn user identity for capture/recall attribution.

        Hermes' ``MemoryManager.on_turn_start`` fans this hook out to every
        provider, passing the *turn author* kwargs filtered by provider
        signature — declaring ``author_id``/``author_name``/``author_is_bot``
        is what makes them arrive.

        Fail-closed rule: a bot-authored turn, or a turn whose author id is
        missing or fails :func:`_normalize_user_id`, CLEARS the recorded
        identity (``None``) so capture/recall fall back down the chain
        instead of attributing this turn to the previous speaker.
        """
        # turn_count / query / author_name are part of the Hermes contract
        # but carry no identity this provider needs.
        if author_is_bot or not author_id:
            self._current_user = None
            return
        self._current_user = _normalize_user_id(author_id)

    def prefetch(self, query: str, *, session_id: str = "") -> str:
        """Synchronous recall — fetch memories in real-time for the current turn.

        v3: parallel calls to atomic/search (L1) + core/read (L3) + scenario/ls (L2).
        """
        if not query:
            return ""
        if not self._ensure_alive_for_request() or not self._client:
            return ""

        effective_session = session_id or self._session_id
        try:
            # Parallel fetch: L1 memories + L3 core + L2 scene navigation
            results: Dict[str, Any] = {}
            errors: List[str] = []

            def _fetch(label: str, fn):
                try:
                    results[label] = fn()
                except Exception as e:
                    errors.append(f"{label}: {e}")

            threads = [
                threading.Thread(
                    target=_fetch,
                    args=("l1", lambda: self._client.atomic_search(
                        query=query,
                        limit=5,
                        team_id=self._team_id,
                        agent_id=self._agent_id,
                        user_id=self._effective_user_id() or self._user_id,
                    )),
                    daemon=True,
                ),
                threading.Thread(
                    target=_fetch,
                    args=("l3", lambda: self._client.core_read(
                        team_id=self._team_id,
                        agent_id=self._agent_id,
                        user_id=self._effective_user_id() or self._user_id,
                    )),
                    daemon=True,
                ),
                threading.Thread(
                    target=_fetch,
                    args=("l2", lambda: self._client.scenario_ls(
                        team_id=self._team_id,
                        agent_id=self._agent_id,
                        user_id=self._effective_user_id() or self._user_id,
                    )),
                    daemon=True,
                ),
            ]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=self._client._timeout if self._client else 10)

            if errors:
                logger.warning("memory-tencentdb prefetch partial failures: %s", "; ".join(errors))

            # Build recall context from results
            parts: List[str] = []

            # L1 memories
            l1_data = results.get("l1", {})
            l1_items = l1_data.get("data", {}).get("items", [])
            if l1_items:
                lines = []
                for m in l1_items:
                    mtype = m.get("type", "unknown")
                    content = m.get("content", "")
                    lines.append(f"- [{mtype}] {content}")
                parts.append(
                    "<relevant-memories>\n"
                    "以下是当前对话召回的相关记忆，仅作为参考：\n\n"
                    + "\n".join(lines)
                    + "\n</relevant-memories>"
                )

            # L3 core (persona) — injection view only (doctrine kept, inlined
            # scene index dropped; the store keeps the full text).
            l3_data = results.get("l3", {})
            core_text = l3_data.get("data", {}).get("content", "")
            if core_text:
                core_text = compress_persona(core_text)
                if core_text:
                    parts.append(f"<user-core>\n{core_text}\n</user-core>")

            # L2 scene navigation
            l2_data = results.get("l2", {})
            l2_entries = l2_data.get("data", {}).get("entries", [])
            if l2_entries:
                lines = []
                for s in l2_entries:
                    name = s.get("path", "").replace(".md", "")
                    lines.append(f"- Scene: {name}")
                parts.append(
                    "<scene-navigation>\n"
                    "Available scenes:\n"
                    + "\n".join(lines)
                    + "\n</scene-navigation>"
                )

                # The one scene block the query actually points at, inlined as
                # read-only context (its body was dropped from <user-core>, and
                # cron turns only ever get scene NAMES without this). One extra
                # read, only when a name matches; failures stay non-fatal.
                try:
                    scene_path = pick_scene_for_query(query, [s.get("path", "") for s in l2_entries])
                    if scene_path:
                        scene_resp = self._client.scenario_read(
                            path=scene_path,
                            team_id=self._team_id,
                            agent_id=self._agent_id,
                            user_id=self._effective_user_id() or self._user_id,
                        )
                        scene_body = (scene_resp.get("data") or {}).get("content") or ""
                        if scene_body:
                            if len(scene_body) > _SCENE_HINT_MAX_CHARS:
                                scene_body = scene_body[:_SCENE_HINT_MAX_CHARS].rstrip() + "\n[…trimmed]"
                            parts.append(
                                "<scene-block>\n"
                                f"Scene: {scene_path.replace('.md', '')}\n\n{scene_body}\n"
                                "</scene-block>"
                            )
                except Exception as scene_err:
                    logger.debug("memory-tencentdb scene-block prefetch skipped: %s", scene_err)

            self._record_success()
            return "\n\n".join(parts) if parts else ""
        except Exception as e:
            self._record_failure()
            logger.debug("memory-tencentdb prefetch failed: %s", e)
            self._try_recover_gateway()
            return ""

    def queue_prefetch(self, query: str, *, session_id: str = "") -> None:
        """No-op — recall is done synchronously in prefetch()."""
        pass

    def sync_turn(
        self,
        user_content: str,
        assistant_content: str,
        *,
        session_id: str = "",
        turn_author: Optional[Dict[str, Any]] = None,
        memory_write: Optional[Dict[str, Any]] = None,
    ) -> None:
        """Send the turn to Gateway for capture (non-blocking).

        v3: uses /v3/conversation/add with messages array.

        ``turn_author`` is the per-turn author snapshot Hermes passes when the
        provider's signature accepts it (same ``{"id", "name", "is_bot"}``
        shape as the ``on_turn_start`` kwargs). Its id is snapshotted HERE,
        at call time — never re-read from ``self._current_user`` inside the
        background thread, which by then may already describe the NEXT turn.

        ``memory_write`` is a scheduled turn's capture policy (Hermes forwards it
        through the same signature gate): ``{"mode": "none"}`` skips the capture
        entirely; ``{"mode": "output_only", "label": ...}`` replaces the user side
        with ``label`` so a cron task book never reaches memory while the
        assistant output still does (2026-12-06 operator ruling: only the weekly
        report persists, and only its output). Absent/unknown mode → capture in
        full, exactly as before.
        """
        if not self._ensure_alive_for_request() or not self._client:
            return

        policy = memory_write if isinstance(memory_write, dict) else None
        mode = (policy or {}).get("mode")
        if mode == "none":
            logger.debug("memory-tencentdb sync skipped: memory_write mode=none")
            return
        user_for_memory = user_content
        if mode == "output_only":
            label = (policy or {}).get("label")
            user_for_memory = label.strip() if isinstance(label, str) and label.strip() else "[cron turn]"

        effective_session = session_id or self._session_id
        client = self._client

        # Capture attribution (chain step 1): a non-bot, valid turn_author id
        # wins; anything else falls back to the on_turn_start-recorded
        # identity and the static fallback (steps 2/3).
        turn_author_uid = None
        if isinstance(turn_author, dict) and not turn_author.get("is_bot"):
            turn_author_uid = _normalize_user_id(turn_author.get("id"))
        capture_uid = turn_author_uid or self._effective_user_id() or self._user_id

        # Build v3 messages array with ISO 8601 timestamps
        from datetime import datetime, timezone
        now = datetime.now(timezone.utc)
        user_ts = now.replace(microsecond=max(0, now.microsecond - 1000)).isoformat().replace("+00:00", "Z")
        assistant_ts = now.isoformat().replace("+00:00", "Z")
        messages = [
            {"role": "user", "content": user_for_memory, "timestamp": user_ts},
            {"role": "assistant", "content": assistant_content, "timestamp": assistant_ts},
        ]

        def _sync():
            try:
                client.conversation_add(
                    messages=messages,
                    session_id=effective_session,
                    team_id=self._team_id,
                    agent_id=self._agent_id,
                    user_id=capture_uid,
                )
                self._record_success()
            except Exception as e:
                self._record_failure()
                logger.warning("memory-tencentdb sync failed: %s", e)
                self._try_recover_gateway()

        oldest_to_join: Optional[threading.Thread] = None
        with self._sync_lock:
            self._active_syncs = [t for t in self._active_syncs if t.is_alive()]
            if len(self._active_syncs) >= _MAX_INFLIGHT_SYNCS:
                oldest_to_join = self._active_syncs[0]

        if oldest_to_join is not None:
            oldest_to_join.join(timeout=_SYNC_JOIN_TIMEOUT_SECS)
            if oldest_to_join.is_alive():
                logger.warning(
                    "memory-tencentdb sync backlog: oldest sync thread still "
                    "running after %.1fs; %d in-flight threads tracked. "
                    "Continuing with a new sync; Gateway may be hung.",
                    _SYNC_JOIN_TIMEOUT_SECS, len(self._active_syncs),
                )

        thread = threading.Thread(
            target=_sync, daemon=True, name="memory-tencentdb-sync",
        )
        with self._sync_lock:
            self._active_syncs = [t for t in self._active_syncs if t.is_alive()]
            self._active_syncs.append(thread)
        thread.start()

    def shutdown(self) -> None:
        """Clean shutdown — flush and release resources."""
        self._stop_watchdog()

        with self._sync_lock:
            pending = list(self._active_syncs)
            self._active_syncs.clear()

        for t in pending:
            if not t.is_alive():
                continue
            t.join(timeout=_SHUTDOWN_JOIN_TIMEOUT_SECS)
            if t.is_alive():
                logger.warning(
                    "memory-tencentdb shutdown: sync thread %s still alive "
                    "after %.1fs; abandoning (daemon).",
                    t.name, _SHUTDOWN_JOIN_TIMEOUT_SECS,
                )

        # v3 pipeline auto-handles session end; no explicit call needed.
        # if self._client and self._gateway_available:
        #     try:
        #         self._client.end_session(
        #             session_key=self._session_id,
        #             user_id=self._effective_user_id() or self._user_id,
        #         )
        #     except Exception as e:
        #         logger.debug("memory-tencentdb session end failed: %s", e)

        supervisor = self._supervisor
        if supervisor is not None:
            try:
                # Soft release（agent 缓存逐出 / CLI agent 重建）：不带走
                # supervisor 认领的网关。网关是进程级共享设施（多 provider
                # 实例、多 profile 复用同一个 :8420 监听），此前每次逐出
                # 都 SIGTERM 它，等于每条企微 /new 类消息付出 ~2s 重拉 +
                # 掐死在途 L1/L2/L3 管线任务（2026-12-28 实证：20:30 的
                # reset 恰逢 L2 chunk 运行中 → ownership lost）。owned
                # 子进程由 supervisor 的模块级 atexit 杀手在解释器正常
                # 退出时统一收割；fork 守护进程的 os._exit 退出路径绕过
                # atexit，网关届时存活并由下一进程 ensure_running 复用
                # ——与 respawn 脚本托管姿态一致。网关侧 env/钥/**代码**轮换仍须
                # 显式重启网关（脚本托管时代已是如此；tsx 直跑检出源码，
                # 2026-12-28 评审 M-4 补「code」）。
                supervisor.soft_release()
            except Exception as e:
                logger.debug("memory-tencentdb supervisor soft release failed: %s", e)

        self._client = None
        self._gateway_available = False
        self._initialized = False
        self._supervisor = None

    # -- Tools ----------------------------------------------------------------

    def get_tool_schemas(self) -> List[Dict[str, Any]]:
        if self._gateway_available or self._initialized:
            return [MEMORY_SEARCH_SCHEMA, CONVERSATION_SEARCH_SCHEMA, READ_SCENE_SCHEMA]
        if os.environ.get("MEMORY_TENCENTDB_GATEWAY_CMD") or os.environ.get("MEMORY_TENCENTDB_GATEWAY_PORT"):
            return [MEMORY_SEARCH_SCHEMA, CONVERSATION_SEARCH_SCHEMA, READ_SCENE_SCHEMA]
        return []

    def handle_tool_call(self, tool_name: str, args: Dict[str, Any], **kwargs) -> str:
        self._ensure_alive_for_request()
        if not self._client:
            return json.dumps({
                "error": "memory-tencentdb Gateway is not connected. Memory search is temporarily unavailable.",
                "hint": "The Gateway may still be starting up. Try again in a moment.",
            })
        if self._is_breaker_open():
            return json.dumps({"error": "memory-tencentdb Gateway temporarily unavailable (circuit breaker open)."})

        try:
            if tool_name == "memory_tencentdb_memory_search":
                query = args.get("query", "")
                if not query:
                    return json.dumps({"error": "Missing required parameter: query"})
                result = self._client.atomic_search(
                    query=query,
                    limit=_coerce_limit(args.get("limit")),
                    type_filter=args.get("type", ""),
                    team_id=self._team_id,
                    agent_id=self._agent_id,
                    user_id=self._effective_user_id() or self._user_id,
                )
                self._record_success()
                # Unwrap v3 envelope for LLM consumption
                items = result.get("data", {}).get("items", [])
                if not items:
                    return "No memories found for this query."
                lines = []
                for m in items:
                    lines.append(f"- [{m.get('type', '?')}] {m.get('content', '')}")
                return "\n".join(lines)

            if tool_name == "memory_tencentdb_conversation_search":
                query = args.get("query", "")
                if not query:
                    return json.dumps({"error": "Missing required parameter: query"})
                result = self._client.conversation_search(
                    query=query,
                    limit=_coerce_limit(args.get("limit")),
                    team_id=self._team_id,
                    agent_id=self._agent_id,
                    user_id=self._effective_user_id() or self._user_id,
                )
                self._record_success()
                items = result.get("data", {}).get("items", [])
                if not items:
                    return "No conversations found for this query."
                lines = []
                for m in items:
                    role = m.get("role", "?")
                    content = m.get("content", "")
                    lines.append(f"[{role}] {content}")
                return "\n".join(lines)

            if tool_name == "memory_tencentdb_read_scene":
                scene_id = args.get("scene_id", "")
                if not scene_id:
                    return "Error: scene_id is required"
                path = scene_id if scene_id.endswith(".md") else f"{scene_id}.md"
                result = self._client.scenario_read(
                    path=path,
                    team_id=self._team_id,
                    agent_id=self._agent_id,
                    user_id=self._effective_user_id() or self._user_id,
                )
                self._record_success()
                content = result.get("data", {}).get("content", "")
                if not content:
                    return f"Scene '{scene_id}' is empty or not found."
                return content

            return json.dumps({"error": f"Unknown tool: {tool_name}"})

        except Exception as e:
            self._record_failure()
            self._try_recover_gateway()
            return json.dumps({"error": f"Tool call failed: {e}"})

    # -- Optional hooks -------------------------------------------------------

    def on_memory_write(self, action: str, target: str, content: str) -> None:
        """Mirror built-in memory writes to memory-tencentdb for indexing."""
        pass

    def on_session_end(self, messages: List[Dict[str, Any]]) -> None:
        """Trigger session-level flush on the Gateway.

        v3: pipeline auto-handles session end via timer-based scanning.
        The explicit POST /session/end is no longer needed; kept as no-op.
        """
        # if self._client and self._gateway_available:
        #     try:
        #         self._client.end_session(
        #             session_key=self._session_id,
        #             user_id=self._effective_user_id() or self._user_id,
        #         )
        #     except Exception as e:
        #         logger.debug("memory-tencentdb on_session_end failed: %s", e)
        logger.debug(
            "memory-tencentdb on_session_end: v3 pipeline auto-handles, no-op "
            "(session=%s)", self._session_id,
        )

    # -- Config ---------------------------------------------------------------

    def get_config_schema(self) -> List[Dict[str, Any]]:
        return [
            {
                "key": "gateway_cmd",
                "description": "Command to start the memory-tencentdb Gateway (e.g. 'node --import tsx /path/to/server.ts')",
                "env_var": "MEMORY_TENCENTDB_GATEWAY_CMD",
                "required": False,
            },
            {
                "key": "gateway_host",
                "description": "Gateway host",
                "default": "127.0.0.1",
                "env_var": "MEMORY_TENCENTDB_GATEWAY_HOST",
            },
            {
                "key": "gateway_port",
                "description": "Gateway port",
                "default": "8420",
                "env_var": "MEMORY_TENCENTDB_GATEWAY_PORT",
            },
            {
                "key": "gateway_api_key",
                "description": (
                    "Optional Bearer token attached to outbound Gateway "
                    "requests. Set this to the same secret you configure on "
                    "the Gateway side (``TDAI_GATEWAY_API_KEY`` / "
                    "``server.apiKey``) so the Bearer comparison succeeds. "
                    "Leave unset to skip the Authorization header entirely "
                    "(legacy default; matches an open Gateway)."
                ),
                "secret": True,
                "required": False,
                "env_var": "MEMORY_TENCENTDB_GATEWAY_API_KEY",
            },
            {
                "key": "llm_api_key",
                "description": "LLM API key (for Gateway's standalone LLM calls)",
                "secret": True,
                "required": True,
                "env_var": "MEMORY_TENCENTDB_LLM_API_KEY",
            },
            {
                "key": "llm_base_url",
                "description": "LLM API base URL",
                "default": "https://api.openai.com/v1",
                "env_var": "MEMORY_TENCENTDB_LLM_BASE_URL",
            },
            {
                "key": "llm_model",
                "description": "LLM model name",
                "default": "gpt-4o",
                "env_var": "MEMORY_TENCENTDB_LLM_MODEL",
            },
        ]


# ---------------------------------------------------------------------------
# Plugin entry point
# ---------------------------------------------------------------------------

def register(ctx) -> None:
    """Register memory-tencentdb as a memory provider plugin."""
    ctx.register_memory_provider(MemoryTencentdbProvider())
