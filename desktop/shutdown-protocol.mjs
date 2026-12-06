/**
 * Shared graceful-shutdown coordinator between parent desktop launchers (`desktop/launch.mjs` and
 * `scripts/dev.mjs --desktop`) and Electron main (`desktop/main.mjs`).
 *
 * Protocol over child stdin / stdout:
 * - Parent -> Child (`stdin`): `QIXUE_SHUTDOWN\n` (kept writable so cancelled quits can retry).
 * - Child -> Parent (`stdout`):
 *   - `QIXUE_SHUTDOWN_ALIVE\n`: renderer save heartbeat or window handoff progress; resets stall watchdog.
 *   - `QIXUE_SHUTDOWN_DRAINING\n`: all renderer save barriers succeeded; switches to backend drain timer.
 *   - `QIXUE_SHUTDOWN_CANCELLED\n`: save failed / user kept editing; cancels all kill timers and re-arms SIGINT/SIGTERM.
 */
export function attachDesktopShutdownProtocol(
  child,
  { stallTimeoutMs = 140_000, drainTimeoutMs = 12_000 } = {},
) {
  let stopping = false;
  let draining = false;
  let stallTimeout;
  let drainTimeout;
  let stdoutBuffer = '';

  const clearTimers = () => {
    if (stallTimeout) { clearTimeout(stallTimeout); stallTimeout = undefined; }
    if (drainTimeout) { clearTimeout(drainTimeout); drainTimeout = undefined; }
  };

  const resetStallTimeout = () => {
    if (!stopping || draining) return;
    if (stallTimeout) clearTimeout(stallTimeout);
    stallTimeout = setTimeout(() => child.kill(), stallTimeoutMs);
    stallTimeout.unref();
  };

  const armDrainTimeout = () => {
    draining = true;
    if (stallTimeout) { clearTimeout(stallTimeout); stallTimeout = undefined; }
    if (drainTimeout) return;
    drainTimeout = setTimeout(() => child.kill(), drainTimeoutMs);
    drainTimeout.unref();
  };

  const cancelShutdown = () => {
    stopping = false;
    draining = false;
    clearTimers();
  };

  if (child.stdout) {
    child.stdout.on('data', chunk => {
      stdoutBuffer += chunk.toString('utf8');
      for (let nl; (nl = stdoutBuffer.indexOf('\n')) >= 0;) {
        const line = stdoutBuffer.slice(0, nl).trim();
        stdoutBuffer = stdoutBuffer.slice(nl + 1);
        if (line === 'QIXUE_SHUTDOWN_ALIVE') resetStallTimeout();
        else if (line === 'QIXUE_SHUTDOWN_DRAINING') armDrainTimeout();
        else if (line === 'QIXUE_SHUTDOWN_CANCELLED') cancelShutdown();
      }
      process.stdout.write(chunk);
    });
  }

  child.once('exit', cancelShutdown);

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      draining = false;
      if (child.stdin?.writable) child.stdin.write('QIXUE_SHUTDOWN\n');
      resetStallTimeout();
    });
  }
}
