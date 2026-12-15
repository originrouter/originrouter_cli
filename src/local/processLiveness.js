// A pid alone does not identify a process: the kernel reuses pids, so a
// registry file left behind by a dead process would look like a live session
// the moment its pid comes round again. Every liveness check here pairs the
// pid with the process's own start time and compares the two.
//
// `ps -o etime=` is the only source for that start time that is the same
// number on every machine. `lstart` reads better but its format follows the
// locale — on a Chinese macOS it prints `三 11月/ 4 23:13:51 2026` — and it
// is stamped in the local timezone, while the values we compare against are
// UTC epochs. A string comparison would fail on every machine but an English
// one in UTC. `etime` is a bare `[[dd-]hh:]mm:ss` counter, so the same
// process yields the same number everywhere.
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const runFileAsync = promisify(execFile);
const WINDOWS_START_CACHE_TTL_MS = 5_000;
const windowsStartCache = new Map();
const WINDOWS_QUERY_OPTIONS = { encoding: "utf8", windowsHide: true, timeout: 3_000 };
const PS_QUERY_OPTIONS = { encoding: "utf8", timeout: 3_000 };

export function resetProcessLivenessCacheForTest() {
  windowsStartCache.clear();
}

// `etime` counts in whole seconds, and the `ps` snapshot is taken a moment
// before we read the clock, so the derived start time is off by up to a
// second. Two seconds of slack absorbs that without widening the window
// enough to mistake a recycled pid for the original process.
const START_TIME_TOLERANCE_MS = 2000;

export function parseElapsedSeconds(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  const [days, clock] = text.includes("-")
    ? [text.slice(0, text.indexOf("-")), text.slice(text.indexOf("-") + 1)]
    : [null, text];
  const parts = clock.split(":");
  if (parts.length === 2 && /^\d+:\d{2}$/.test(clock)) parts.unshift("0");
  if (parts.length !== 3) return null;
  const [hours, minutes, seconds] = parts.map((part) => Number(part));
  if (![hours, minutes, seconds].every((part) => Number.isFinite(part))) {
    return null;
  }
  return (Number(days || 0) * 86400) + (hours * 3600) + (minutes * 60) + seconds;
}

function pidExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists under another user/elevation level.
    return error?.code === "EPERM";
  }
}

function prepareWindowsQuery(wanted, now, isPidAlive) {
  const starts = new Map();
  const missing = [];
  for (const [pid, { expiresAt }] of windowsStartCache) {
    if (expiresAt <= now) windowsStartCache.delete(pid);
  }
  for (const pid of wanted) {
    if (!isPidAlive(pid)) {
      windowsStartCache.delete(pid);
      continue;
    }
    const cached = windowsStartCache.get(pid);
    if (cached) starts.set(pid, cached.epochMs);
    else missing.push(pid);
  }
  return { starts, missing };
}

function windowsQueryArgs(pids) {
  const filter = pids.map((pid) => "ProcessId=" + pid).join(" OR ");
  const script = "Get-CimInstance Win32_Process -Filter '" + filter
    + "' | ForEach-Object { if ($_.CreationDate) { \"$($_.ProcessId) $(([DateTimeOffset]$_.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds())\" } }";
  return ["-NoProfile", "-NonInteractive", "-Command", script];
}

function storeWindowsStarts(output, query, { now, isPidAlive }, sampledAt) {
  const expiresAt = sampledAt + WINDOWS_START_CACHE_TTL_MS;
  for (const line of String(output).split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(\d+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const epochMs = Number(match[2]);
    if (!query.missing.includes(pid) || !Number.isFinite(epochMs) || !isPidAlive(pid)) continue;
    query.starts.set(pid, epochMs);
    if (now() < expiresAt && (windowsStartCache.get(pid)?.expiresAt ?? 0) <= expiresAt) {
      windowsStartCache.set(pid, { epochMs, expiresAt });
    }
  }
}

function readWindowsProcessStartEpochs(wanted, {
  exec = execFileSync, now = Date.now, isPidAlive = pidExists,
} = {}) {
  const sampledAt = now();
  const query = prepareWindowsQuery(wanted, sampledAt, isPidAlive);
  if (!query.missing.length) return { starts: query.starts, queried: true };
  try {
    const output = exec("powershell.exe", windowsQueryArgs(query.missing), {
      ...WINDOWS_QUERY_OPTIONS, stdio: ["ignore", "pipe", "ignore"],
    });
    storeWindowsStarts(output, query, { now, isPidAlive }, sampledAt);
    return { starts: query.starts, queried: true };
  } catch {
    return { starts: query.starts, queried: false };
  }
}

function wantedPids(pids) {
  return [...new Set(pids.map(Number).filter((pid) => Number.isInteger(pid) && pid > 0))];
}

function psArgs(wanted) {
  return ["-o", "pid=,etime=", "-p", wanted.join(",")];
}

function readPsStarts(wanted, output, sampledAt) {
  const starts = new Map();
  for (const line of String(output || "").split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const elapsed = parseElapsedSeconds(match[2]);
    if (!wanted.includes(pid) || elapsed === null) continue;
    starts.set(pid, sampledAt - (elapsed * 1000));
  }
  return starts;
}

// The start time of every pid in `pids`, as a UTC epoch in milliseconds.
// A pid that is not running has no entry in the map.
export function readProcessStartEpochs(pids, options = {}) {
  const { ps, now = Date.now, platform = process.platform } = options;
  const wanted = wantedPids(pids);
  if (wanted.length === 0) return new Map();
  if (platform === "win32" && !ps) return readWindowsProcessStartEpochs(wanted, options).starts;

  let output = "";
  if (ps) output = ps(psArgs(wanted));
  else try {
    output = execFileSync("ps", psArgs(wanted), { ...PS_QUERY_OPTIONS, stdio: ["ignore", "pipe", "ignore"] });
  } catch (error) {
    // ps can exit nonzero while reporting some of the requested live PIDs.
    output = error.stdout || "";
  }
  return readPsStarts(wanted, output, now());
}

export async function readProcessStartEpochsAsync(pids, {
  ps, now = Date.now, platform = process.platform, isPidAlive = pidExists, execAsync = runFileAsync,
} = {}) {
  const wanted = wantedPids(pids);
  if (wanted.length === 0) return new Map();
  if (platform === "win32" && !ps) {
    const sampledAt = now();
    const query = prepareWindowsQuery(wanted, sampledAt, isPidAlive);
    if (query.missing.length) {
      try {
        const { stdout } = await execAsync("powershell.exe", windowsQueryArgs(query.missing), WINDOWS_QUERY_OPTIONS);
        storeWindowsStarts(stdout, query, { now, isPidAlive }, sampledAt);
      } catch {}
    }
    return query.starts;
  }
  let output = "";
  if (ps) output = await ps(psArgs(wanted));
  else try {
    ({ stdout: output } = await execAsync("ps", psArgs(wanted), PS_QUERY_OPTIONS));
  } catch (error) {
    output = error.stdout || "";
  }
  return readPsStarts(wanted, output, now());
}

// The start time of one process, or null when it is not running.
export function processStartEpochMs(pid, { ps = null, now = Date.now, platform = process.platform } = {}) {
  return readProcessStartEpochs([pid], { ps, now, platform }).get(Number(pid)) ?? null;
}

// Whether `pid` is still the process that started at `startedAt`.
//
// `startedAt` is compared rather than trusted: a pid that has been recycled
// since the registry file was written answers "alive" to a plain kill(0),
// and mistaking it for the original process is exactly the mistake this
// module exists to prevent. A caller that has no start time to compare
// against gets the weaker answer.
export function isSameLiveProcess(pid, startedAt, {
  ps = null,
  now = Date.now,
  toleranceMs = START_TIME_TOLERANCE_MS,
  platform = process.platform,
} = {}) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return false;
  if (platform === "win32" && !ps) {
    if (!pidExists(numericPid)) {
      windowsStartCache.delete(numericPid);
      return false;
    }
    const { starts, queried } = readWindowsProcessStartEpochs([numericPid], { now });
    const start = starts.get(numericPid) ?? null;
    if (start === null) {
      // If PowerShell could not run on this host, avoid falsely treating a live
      // PID as dead and stealing active thread locks.
      return !queried;
    }
    if (!Number.isFinite(Number(startedAt))) return true;
    return Math.abs(start - Number(startedAt)) <= toleranceMs;
  }
  const start = processStartEpochMs(numericPid, { ps, now, platform });
  if (start === null) return false;
  if (!Number.isFinite(Number(startedAt))) return true;
  return Math.abs(start - Number(startedAt)) <= toleranceMs;
}
