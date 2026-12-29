"""GatewaySupervisor — manages the memory-tencentdb Gateway Node.js sidecar process.

``initialize()`` probes the configured address first: a healthy Gateway
(ours, a previous process's, or an externally managed one) is reused as-is;
otherwise we spawn one and wait for /health.

Lifecycle contract (2026-12-28 rework):
  * ``soft_release()`` — the agent-eviction / CLI-rebuild path — does NOT
    kill the Gateway. The Gateway is process-shared infrastructure and
    spawned children are tracked in a module-level owned-registry.
  * ``shutdown()`` — explicit operator / full-close path — still kills the
    child we spawned.
  * An ``atexit`` killer reaps all owned children when the interpreter
    exits normally. Boundary: the hermes daemon's graceful-shutdown funnel
    ends in ``os._exit`` (bypasses atexit) — there the Gateway survives
    and the next process's ``ensure_running()`` reuses it, same posture as
    an externally managed (script/systemd-owned) Gateway.
"""

from __future__ import annotations

import atexit
import contextlib
import logging
import os
import re
import shlex
import signal
import subprocess
import tempfile
import threading
import time
from typing import Dict, IO, Iterator, List, Optional

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows fallback
    fcntl = None  # type: ignore[assignment]

from .client import MemoryTencentdbSdkClient

logger = logging.getLogger(__name__)

# Default Gateway address
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8420

# Health check parameters
HEALTH_CHECK_INTERVAL = 0.5  # seconds between checks
HEALTH_CHECK_MAX_WAIT = 30   # max seconds to wait for Gateway to start
HEALTH_CHECK_RETRIES = 3     # retries for is_running check

# Log file rotation parameters
LOG_TAIL_BYTES_ON_CRASH = 2048  # bytes of stderr log to surface on startup crash

# Startup single-flight state. The thread lock prevents multiple supervisor
# instances in the same Python process from spawning the same Gateway
# concurrently; the optional fcntl lock extends the guard across processes.
_START_LOCKS: Dict[str, threading.Lock] = {}
_START_LOCKS_GUARD = threading.Lock()


def _lock_key(host: str, port: int) -> str:
    safe_host = re.sub(r"[^A-Za-z0-9_.-]", "_", host)
    return f"{safe_host}-{port}"


@contextlib.contextmanager
def _startup_singleflight(host: str, port: int) -> Iterator[None]:
    key = _lock_key(host, port)
    with _START_LOCKS_GUARD:
        thread_lock = _START_LOCKS.setdefault(key, threading.Lock())

    lock_path = os.path.join(tempfile.gettempdir(), f"memory-tencentdb-gateway-{key}.lock")
    with thread_lock:
        lock_file = None
        try:
            if fcntl is not None:
                lock_file = open(lock_path, "a", encoding="utf-8")
                fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
            yield
        finally:
            if lock_file is not None:
                try:
                    fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)
                finally:
                    lock_file.close()


# ---------------------------------------------------------------------------
# Owned-Gateway registry (process lifetime)
#
# Soft release (agent-cache eviction / CLI agent rebuild) must NOT kill a
# Gateway the supervisor spawned: the Gateway is process-shared
# infrastructure (multiple provider instances and profiles attach to the
# same :8420 listener), and killing it on every eviction turned each
# session reset into a ~2s respawn plus in-flight pipeline-task loss
# (L1/L2/L3 claims die with the process group). Instead, spawned children
# are registered here and reaped by an atexit killer when the interpreter
# exits normally. Known boundary: the hermes daemon's graceful-shutdown
# funnel ends in ``os._exit`` which bypasses atexit — on that path the
# Gateway survives and the next process's ``ensure_running()`` reuses it,
# exactly like an externally managed (script/systemd-owned) Gateway.
# Rotating Gateway-side env/keys/code therefore still requires an explicit
# Gateway restart. A spawned-but-hung Gateway (alive, health failing) is
# reclaimed by ``ensure_running()`` with a bounded SIGTERM — the only
# in-process recovery path left under the soft-release contract.
# ---------------------------------------------------------------------------


class _OwnedGateway:
    """Bookkeeping for one Gateway child this process spawned."""

    __slots__ = ("popen", "stdout_log", "stderr_log")

    def __init__(
        self,
        popen: "subprocess.Popen[bytes]",
        stdout_log: Optional[IO[bytes]],
        stderr_log: Optional[IO[bytes]],
    ) -> None:
        self.popen = popen
        self.stdout_log = stdout_log
        self.stderr_log = stderr_log


_OWNED_GATEWAYS: List[_OwnedGateway] = []
_OWNED_GATEWAYS_GUARD = threading.Lock()
_EXIT_KILLER_REGISTERED = False


def _close_log_handle(handle: Optional[IO[bytes]]) -> None:
    if handle is not None:
        try:
            handle.close()
        except Exception:
            pass


def _register_owned(
    popen: "subprocess.Popen[bytes]",
    stdout_log: Optional[IO[bytes]],
    stderr_log: Optional[IO[bytes]],
) -> _OwnedGateway:
    """Track a freshly spawned Gateway child for exit-time reaping."""
    global _EXIT_KILLER_REGISTERED
    with _OWNED_GATEWAYS_GUARD:
        # Drop entries for children that already exited (crash-then-respawn
        # leaves a dead Popen behind — keeping it would only delay handle
        # close until interpreter exit).
        dead = [e for e in _OWNED_GATEWAYS if e.popen.poll() is not None]
        for e in dead:
            _OWNED_GATEWAYS.remove(e)
        entry = _OwnedGateway(popen, stdout_log, stderr_log)
        _OWNED_GATEWAYS.append(entry)
        if not _EXIT_KILLER_REGISTERED:
            atexit.register(_kill_owned_gateways_at_exit)
            _EXIT_KILLER_REGISTERED = True
    for e in dead:
        _close_log_handle(e.stdout_log)
        _close_log_handle(e.stderr_log)
    return entry


def _discard_owned(entry: _OwnedGateway) -> None:
    """Remove an entry from the registry and close its log handles.

    Used by the explicit ``shutdown()`` path: once we killed the child
    ourselves the registry must not try to reap it again at exit.
    """
    with _OWNED_GATEWAYS_GUARD:
        try:
            _OWNED_GATEWAYS.remove(entry)
        except ValueError:
            pass
    _close_log_handle(entry.stdout_log)
    _close_log_handle(entry.stderr_log)


def _kill_owned_gateways_at_exit() -> None:
    """atexit hook: SIGTERM every Gateway this process spawned.

    SIGKILL fallback after a bounded wait, mirroring ``shutdown()``.
    Tolerant of already-dead children; never raises (an atexit handler
    that raises gets its traceback truncated by the interpreter anyway).
    Re-snapshots the registry after each sweep: a daemon thread registering
    a child concurrently with this hook (snapshot → clear → kill outside
    the lock) must not leave it unreaped (2026-12-28 评审 N-8).
    """
    while True:
        with _OWNED_GATEWAYS_GUARD:
            entries = list(_OWNED_GATEWAYS)
            _OWNED_GATEWAYS.clear()
        if not entries:
            return
        for entry in entries:
            try:
                proc = entry.popen
                if proc.poll() is None:
                    # start_new_session=True → kill the whole process group so
                    # `pnpm -> tsx -> node` descendants do not survive the parent
                    # (same rationale as the explicit shutdown() path).
                    try:
                        os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
                    except Exception:
                        proc.terminate()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        try:
                            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
                        except Exception:
                            proc.kill()
                        try:
                            proc.wait(timeout=2)
                        except Exception:
                            pass
            except Exception:
                pass
            finally:
                _close_log_handle(entry.stdout_log)
                _close_log_handle(entry.stderr_log)


class GatewaySupervisor:
    """Manages the memory-tencentdb Gateway sidecar lifecycle."""

    def __init__(
        self,
        host: str = DEFAULT_HOST,
        port: int = DEFAULT_PORT,
        gateway_cmd: Optional[str] = None,
        api_key: Optional[str] = None,
    ):
        """Construct the supervisor.

        Args:
            host: Gateway bind host.
            port: Gateway bind port.
            gateway_cmd: Shell command to spawn the Gateway. Falls back to
                ``MEMORY_TENCENTDB_GATEWAY_CMD`` env var when None.
            api_key: Optional Gateway Bearer token used by the **client**
                (every outbound request adds ``Authorization: Bearer <key>``).
                The supervisor does NOT propagate this value to the spawned
                Gateway's environment — turning auth on at the Gateway is the
                operator's responsibility (set ``TDAI_GATEWAY_API_KEY`` /
                ``server.apiKey`` on the Gateway side directly, in the same
                place you'd configure its port and data dir). Both ends must
                see the same secret; the plugin only handles the client half.
                ``None`` / empty means "do not attach an Authorization
                header", which preserves the legacy default.
        """
        self._host = host
        self._port = port
        self._base_url = f"http://{host}:{port}"
        self._api_key = (api_key or "").strip() or None
        self._client = MemoryTencentdbSdkClient(
            base_url=self._base_url,
            timeout=5,
            api_key=self._api_key,
            service_id="default",
        )
        self._process: Optional[subprocess.Popen] = None
        # Registry entry for the child we spawned (None when we attached to
        # an externally managed Gateway instead of spawning one).
        self._owned_entry: Optional[_OwnedGateway] = None
        # File handles for child's stdout/stderr. Kept open for the lifetime of
        # the process so the kernel pipe buffer never fills up (otherwise the
        # Gateway's event loop would block on write() after ~64 KB of logs).
        self._stdout_log: Optional[IO[bytes]] = None
        self._stderr_log: Optional[IO[bytes]] = None
        self._stderr_log_path: Optional[str] = None
        self._shutdown_requested = False

        # Resolve Gateway command
        # Priority: explicit arg > MEMORY_TENCENTDB_GATEWAY_CMD env
        self._gateway_cmd = gateway_cmd or os.environ.get("MEMORY_TENCENTDB_GATEWAY_CMD", "")

    def is_running(self) -> bool:
        """Check if the Gateway is currently responding to health checks."""
        for _ in range(HEALTH_CHECK_RETRIES):
            try:
                result = self._client.health(timeout=2)
                return result.get("status") in ("ok", "degraded")
            except Exception:
                time.sleep(0.2)
        return False

    def is_process_alive(self) -> bool:
        """Return True iff we have spawned a child and it has not exited.

        Distinct from ``is_running()``:
          * ``is_running`` performs a network health check — slow, but works
            even when the Gateway was started externally (systemd, manual run).
          * ``is_process_alive`` only inspects our own ``Popen`` handle — fast,
            and lets the watchdog notice an exited child without paying for an
            HTTP round-trip every tick.

        Returns False when we never spawned a child, or when the child has
        exited (``poll()`` returns a non-None code). The watchdog combines
        both checks: ``is_process_alive() or is_running()`` — only when both
        say "no" do we attempt a re-spawn.
        """
        proc = self._process
        if proc is None:
            return False
        return proc.poll() is None

    def _reap_dead_process(self) -> None:
        """Drop the reference to a child we spawned that has since exited.

        Called from ``ensure_running`` so that a re-spawn after a crash does
        not leak the previous ``Popen`` handle (the kernel still owns the
        zombie until ``wait()``-style call). Safe to call when the process
        is still alive — it's a no-op in that case.
        """
        proc = self._process
        if proc is None:
            return
        if proc.poll() is None:
            return  # still alive
        try:
            # poll() already reaped the child via waitpid internally on POSIX,
            # so there is nothing more to do here. Just drop our handle and
            # close the log files we opened for this run.
            rc = proc.returncode
            logger.warning(
                "memory-tencentdb Gateway: previous child exited (code=%s); "
                "reaping before respawn.", rc,
            )
        finally:
            self._process = None
            self._close_log_handles()

    def ensure_running(self) -> bool:
        """Ensure the Gateway is running. Start it if not.

        Returns True if the Gateway is available, False if startup failed.
        """
        if self.is_running():
            logger.info("memory-tencentdb Gateway already running at %s", self._base_url)
            return True

        with _startup_singleflight(self._host, self._port):
            # Another supervisor may have started the Gateway while we were
            # waiting on the single-flight lock. Re-probe before spawning.
            if self.is_running():
                logger.info(
                    "memory-tencentdb Gateway became available at %s while waiting for startup lock",
                    self._base_url,
                )
                return True

            # If we previously spawned a child and it has since died, drop the
            # stale Popen handle so the new spawn below isn't shadowed by a
            # zombie reference. Without this, a crashed-then-respawned Gateway
            # would keep ``self._process`` pointing at the dead PID forever and
            # ``is_process_alive()`` would mislead the watchdog.
            self._reap_dead_process()

            # 评审 M-5（2026-12-28）：走到这里说明健康探活已经失败。若端口占用者是
            # **我们自己 spawn 的、活着但挂死**的子进程（活而不健），对它做一次有界
            # SIGTERM 回收再走下方的重拉——soft_release 合同不再杀网关后，这条是
            # owned 子进程唯一的进程内回收路径；旧合同靠逐出杀进程，新合同下只认
            # 注册表里自己的孩子，外部（脚本/launchd 托管）网关 `self._process`
            # 为 None，绝不碰。
            proc = self._process
            if proc is not None and proc.poll() is None:
                logger.warning(
                    "memory-tencentdb Gateway we spawned is alive but unhealthy "
                    "(port %s); reclaiming it with a bounded SIGTERM",
                    self._port,
                )
                try:
                    os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
                except Exception:
                    proc.terminate()
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    logger.warning(
                        "memory-tencentdb Gateway did not exit in 10s, sending SIGKILL"
                    )
                    try:
                        os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
                    except Exception:
                        proc.kill()
                    try:
                        proc.wait(timeout=5)
                    except Exception:
                        pass
                entry = self._owned_entry
                self._process = None
                self._owned_entry = None
                if entry is not None:
                    # 注册表不得在 exit 时再收殓已回收的孩子
                    _discard_owned(entry)
                else:
                    self._close_log_handles()

            # Try to start the Gateway
            if not self._gateway_cmd:
                logger.warning(
                    "memory-tencentdb Gateway is not running and no gateway command configured. "
                    "Set MEMORY_TENCENTDB_GATEWAY_CMD environment variable or pass gateway_cmd to supervisor. "
                    "memory-tencentdb memory will be unavailable."
                )
                return False

            logger.info("Starting memory-tencentdb Gateway: %s", self._gateway_cmd)
            self._shutdown_requested = False

            try:
                env = os.environ.copy()
                # The Python provider historically used MEMORY_TENCENTDB_* while
                # src/gateway/config.ts reads TDAI_GATEWAY_*. Export both so a
                # non-default supervisor port cannot accidentally spawn a child
                # that still binds the default 8420.
                env["MEMORY_TENCENTDB_GATEWAY_PORT"] = str(self._port)
                env["MEMORY_TENCENTDB_GATEWAY_HOST"] = self._host
                env["TDAI_GATEWAY_PORT"] = str(self._port)
                env["TDAI_GATEWAY_HOST"] = self._host
                # Note: we deliberately do NOT inject TDAI_GATEWAY_API_KEY into
                # the child's env from here. Whether the Gateway enforces auth is
                # the operator's call — they configure it on the Gateway side
                # (env, yaml, docker run, systemd unit) just like any other
                # Gateway setting. The supervisor's ``api_key`` is purely the
                # client-side Bearer token used for outbound requests.

                # Redirect child stdout/stderr to log files instead of PIPE.
                # Using PIPE without an active reader will deadlock the child once
                # the pipe buffer (~64 KB) fills up. A log directory next to the
                # data dir keeps logs inspectable on crash while eliminating the
                # blocking risk entirely.
                log_dir = self._resolve_log_dir()
                try:
                    os.makedirs(log_dir, exist_ok=True)
                except OSError as e:
                    logger.warning(
                        "memory-tencentdb Gateway: failed to create log dir %s (%s); "
                        "falling back to DEVNULL", log_dir, e,
                    )
                    log_dir = None

                if log_dir is not None:
                    stdout_path = os.path.join(log_dir, "gateway.stdout.log")
                    stderr_path = os.path.join(log_dir, "gateway.stderr.log")
                    # Append mode: preserve previous runs for postmortem.
                    self._stdout_log = open(stdout_path, "ab", buffering=0)
                    self._stderr_log = open(stderr_path, "ab", buffering=0)
                    self._stderr_log_path = stderr_path
                    stdout_target: object = self._stdout_log
                    stderr_target: object = self._stderr_log
                else:
                    stdout_target = subprocess.DEVNULL
                    stderr_target = subprocess.DEVNULL

                self._process = subprocess.Popen(
                    shlex.split(self._gateway_cmd),
                    env=env,
                    stdout=stdout_target,
                    stderr=stderr_target,
                    start_new_session=True,
                )
                # Own the child for the rest of this process's lifetime: the
                # registry (not this supervisor instance) reaps it at
                # interpreter exit, so soft-releasing this instance must not
                # orphan the bookkeeping.
                self._owned_entry = _register_owned(
                    self._process, self._stdout_log, self._stderr_log,
                )
            except Exception as e:
                logger.error("Failed to start memory-tencentdb Gateway: %s", e)
                self._close_log_handles()
                return False

            # Keep the lock until the spawned process becomes healthy; otherwise
            # a second waiter can observe the port as down during cold start and
            # launch a duplicate process that immediately hits EADDRINUSE.
            return self._wait_for_health()

    def _resolve_log_dir(self) -> str:
        """Pick a directory to store Gateway stdout/stderr logs.

        Priority:
          1. ``MEMORY_TENCENTDB_LOG_DIR`` env var
          2. ``~/.hermes/logs/memory_tencentdb`` (hermes-style log location)
          3. ``<cwd>/.memory-tencentdb-logs`` (last-resort fallback if $HOME
             is not set — unusual on real systems, but e.g. hermetic tests)

        Note: the supervisor intentionally does *not* derive this from the
        Gateway's data dir — the Gateway owns that path and the supervisor
        no longer tracks it. Keeping our log dir in the hermes log tree also
        avoids interleaving Gateway logs with user-facing memory data.
        """
        env_dir = os.environ.get("MEMORY_TENCENTDB_LOG_DIR")
        if env_dir:
            return env_dir
        home = os.environ.get("HOME") or os.environ.get("USERPROFILE")
        if home:
            return os.path.join(home, ".hermes", "logs", "memory_tencentdb")
        return os.path.join(os.getcwd(), ".memory-tencentdb-logs")

    def _close_log_handles(self) -> None:
        """Close log file handles; safe to call multiple times."""
        for attr in ("_stdout_log", "_stderr_log"):
            handle: Optional[IO[bytes]] = getattr(self, attr, None)
            if handle is not None:
                try:
                    handle.close()
                except Exception:
                    pass
                setattr(self, attr, None)

    def _tail_stderr_log(self, max_bytes: int = LOG_TAIL_BYTES_ON_CRASH) -> str:
        """Return the last `max_bytes` of the stderr log for crash diagnostics."""
        path = self._stderr_log_path
        if not path:
            return ""
        try:
            size = os.path.getsize(path)
            with open(path, "rb") as f:
                if size > max_bytes:
                    f.seek(-max_bytes, os.SEEK_END)
                return f.read().decode("utf-8", errors="replace")
        except Exception:
            return ""

    def _wait_for_health(self) -> bool:
        """Wait for the Gateway to become healthy."""
        start = time.monotonic()
        while time.monotonic() - start < HEALTH_CHECK_MAX_WAIT:
            if self._shutdown_requested:
                logger.info("memory-tencentdb Gateway startup wait cancelled by shutdown")
                return False

            # Check if process died
            if self._process and self._process.poll() is not None:
                rc = self._process.returncode
                # stderr was redirected to a log file; tail it for diagnostics.
                stderr = self._tail_stderr_log()[:500]
                logger.error(
                    "memory-tencentdb Gateway process exited with code %d during startup. "
                    "stderr_log=%s tail=%s",
                    rc, self._stderr_log_path or "<none>", stderr,
                )
                self._close_log_handles()
                return False

            try:
                result = self._client.health(timeout=2)
                if result.get("status") in ("ok", "degraded"):
                    logger.info(
                        "memory-tencentdb Gateway is ready (took %.1fs)",
                        time.monotonic() - start,
                    )
                    return True
            except Exception:
                pass

            time.sleep(HEALTH_CHECK_INTERVAL)

        logger.error(
            "memory-tencentdb Gateway did not become healthy within %ds",
            HEALTH_CHECK_MAX_WAIT,
        )
        return False

    def shutdown(self) -> None:
        """Shut down the managed Gateway process (if we started it).

        Explicit full-close path (operator action / hard teardown) — NOT the
        agent-eviction path, which must call :meth:`soft_release` instead.
        """
        self._shutdown_requested = True
        entry = self._owned_entry
        if self._process is None:
            return

        logger.info("Shutting down memory-tencentdb Gateway...")

        try:
            proc = self._process
            if proc.poll() is None:
                # The Gateway is started with start_new_session=True. Terminate
                # the whole process group so `pnpm -> tsx -> node server.ts`
                # does not leave the real listener orphaned after the top-level
                # wrapper exits.
                try:
                    os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
                except Exception:
                    proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                logger.warning("memory-tencentdb Gateway did not exit in 10s, sending SIGKILL")
                try:
                    os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
                except Exception:
                    proc.kill()
                proc.wait(timeout=5)
        except Exception as e:
            logger.warning("Error shutting down memory-tencentdb Gateway: %s", e)
        finally:
            self._process = None
            self._owned_entry = None
            if entry is not None:
                # Registry must not reap (or re-close handles for) a child we
                # already killed here.
                _discard_owned(entry)
            else:
                self._close_log_handles()

    def soft_release(self) -> None:
        """Release this supervisor WITHOUT killing the Gateway it spawned.

        Called on the agent-eviction / CLI-rebuild path (provider
        ``shutdown()``). The Gateway is process-shared infrastructure —
        multiple provider instances and profiles attach to the same :8420
        listener — so killing it here turned every session reset into a
        ~2s respawn plus in-flight pipeline-task loss. Spawned children
        stay registered in the module-level owned-registry and are reaped
        by the atexit killer when this interpreter exits normally.

        Boundary: the hermes daemon's graceful-shutdown funnel ends in
        ``os._exit`` which bypasses atexit — there the Gateway survives and
        the next process's ``ensure_running()`` reuses it (same posture as
        an externally managed Gateway). Consequence: rotating Gateway-side
        env/keys/code requires an explicit Gateway restart, exactly as it
        already does for script/systemd-owned Gateways. The one in-process
        recovery path that remains for a spawned-but-hung (alive, health
        failing) Gateway is ``ensure_running()``'s bounded SIGTERM reclaim.
        """
        # Deliberately no kill and no handle close: the registry owns the
        # child's bookkeeping until interpreter exit (or an explicit
        # shutdown()). The log handles also stay open — they are the only
        # diagnostic window into the child for the rest of this process's
        # life, and closing our copy would buy nothing (the child holds its
        # own dup'd fds).
        logger.debug(
            "memory-tencentdb Gateway left running across soft release "
            "(owned children are reaped at interpreter exit)"
        )

    @property
    def client(self) -> MemoryTencentdbSdkClient:
        """Get the HTTP client for making API calls."""
        return self._client
