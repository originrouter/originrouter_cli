import { createHash } from "node:crypto";
import { calendarDays, dateKey, sumTokens } from "./usageTypes.js";

const intervalMs = 60_000;
const routeMissingBackoffMs = 30 * 60_000;
const maxRows = 4000;
const syncModel = (raw) =>
  typeof raw === "string" && raw.length <= 128 && !raw.includes("..") &&
  /^[A-Za-z0-9][A-Za-z0-9._:+-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:+-]*)*$/.test(raw)
    ? raw
    : "unknown";
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function dailyRows(ledger, dates) {
  const groups = Map.groupBy(
    ledger.records({ from: dates[0], to: dates.at(-1), grouped: true }).filter((row) => row.totalTokens > 0),
    (row) => JSON.stringify([row.dateKey, row.agentType, syncModel(row.model)]),
  );
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, rows]) => {
    const [date_key, agent_type, model] = JSON.parse(key);
    const totals = sumTokens(rows);
    return {
      date_key, agent_type, model,
      uncached_input_tokens: totals.uncachedInputTokens,
      cache_read_tokens: totals.cacheReadTokens,
      cache_write_tokens: totals.cacheWriteTokens,
      output_tokens: totals.outputTokens,
      reasoning_tokens: totals.reasoningTokens,
      total_tokens: totals.totalTokens,
      session_count: new Set(rows.map((row) => row.nativeSessionId)).size,
    };
  });
}

function* uploads(byDate, dirty, timezone) {
  let batch = { timezone, days: [], replace_dates: [] };
  for (const date of dirty) {
    const rows = byDate.get(date) || [];
    if (batch.days.length + rows.length > maxRows && batch.replace_dates.length) {
      yield batch;
      batch = { timezone, days: [], replace_dates: [] };
    }
    if (rows.length > maxRows) {
      for (let i = 0; i < rows.length; i += maxRows) {
        yield { timezone, days: rows.slice(i, i + maxRows), replace_dates: i === 0 ? [date] : [] };
      }
    } else {
      batch.replace_dates.push(date);
      batch.days.push(...rows);
    }
  }
  if (batch.replace_dates.length) yield batch;
}

export class UsageDailySync {
  constructor({ ledger, timeZone, report, enabled = () => true, now = () => new Date() }) {
    this.ledger = ledger;
    this.timeZone = timeZone;
    this.report = report;
    this.enabled = enabled;
    this.now = now;
    this.lastSuccess = null;
    this.lastHash = null;
    this.dateHashes = new Map();
    this.backoffUntil = 0;
    this.ready = false;
    this.closed = false;
  }

  didIndex() {
    this.ready = true;
    this.schedule();
  }

  schedule() {
    if (this.closed || !this.ready || !this.enabled() || this.timer) return;
    const nowMs = this.now().getTime();
    if (nowMs < this.backoffUntil) return;
    const delay = this.lastSuccess == null ? 0 : Math.max(0, intervalMs - (nowMs - this.lastSuccess));
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().catch(() => {});
    }, delay);
    this.timer.unref();
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }

  async flush() {
    if (this.running) return this.running;
    const nowMs = this.now().getTime();
    if (this.closed || !this.ready || !this.enabled() ||
        nowMs < this.backoffUntil ||
        (this.lastSuccess != null && nowMs - this.lastSuccess < intervalMs)) return false;
    this.running = this.#flush().finally(() => { this.running = null; });
    return this.running;
  }

  async #flush() {
    const dates = calendarDays(dateKey(this.now(), this.timeZone), 365);
    const rows = dailyRows(this.ledger, dates);
    const snapshot = hash([this.timeZone, rows]);
    if (snapshot === this.lastHash) return false;
    const byDate = Map.groupBy(rows, (row) => row.date_key);
    const dateHashes = new Map([...byDate].map(([date, values]) => [date, hash(values)]));
    const dirty = this.lastHash === null ? dates : dates.filter((date) => dateHashes.get(date) !== this.dateHashes.get(date));
    for (const upload of uploads(byDate, dirty, this.timeZone)) {
      if (this.closed || !this.enabled()) return false;
      let ack;
      try { ack = await this.report(upload); } catch { return false; }
      const routeMissing = ack?.routeMissing === true ||
        (ack?.status === 404 && ack?.errorCode !== "device_not_found");
      if (routeMissing) this.backoffUntil = this.now().getTime() + routeMissingBackoffMs;
      if (!ack?.ok) return false;
    }
    this.backoffUntil = 0;
    this.lastHash = snapshot;
    this.dateHashes = dateHashes;
    if (dirty.length) this.lastSuccess = this.now().getTime();
    return dirty.length > 0;
  }
}
