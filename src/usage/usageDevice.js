import { cacheHitRate, calendarDays, dateKey, sumTokens, tokens, usageQuery, workspaceName } from "./usageTypes.js";

const sortTotals = (a, b) => b.totals.totalTokens - a.totals.totalTokens;

function sessionCount(rows) {
  return new Set(rows.map((row) => JSON.stringify([row.agentType, row.nativeSessionId]))).size;
}

function bucket(rows) {
  const totals = sumTokens(rows);
  return { totals, cacheHitRate: cacheHitRate(totals), sessionCount: sessionCount(rows) };
}

function ranking(rows, key, describe) {
  return [...Map.groupBy(rows, key).values()].map((group) => ({
    ...describe(group[0]),
    ...bucket(group),
  })).sort(sortTotals);
}

function streaks(daily) {
  let activeDays = 0;
  let streak = 0;
  let longestStreakDays = 0;
  let yesterdayStreak = 0;
  for (const day of daily) {
    yesterdayStreak = streak;
    if (day.totalTokens > 0) {
      activeDays++;
      streak++;
      longestStreakDays = Math.max(longestStreakDays, streak);
    } else {
      streak = 0;
    }
  }
  return { activeDays, currentStreakDays: streak || yesterdayStreak, longestStreakDays };
}

export function deviceUsage(ledger, { deviceId, timeZone, now, indexing, filters }) {
  const { days, agent, origin } = usageQuery(filters);
  const dates = calendarDays(dateKey(now, timeZone), days);
  const rows = ledger.records({ from: dates[0], to: dates.at(-1), agent, origin, grouped: true });
  const dailyGroups = Map.groupBy(rows, (row) => row.dateKey);
  const daily = dates.map((date) => {
    const group = dailyGroups.get(date) || [];
    return { date, ...(group.length ? sumTokens(group) : tokens()), sessionCount: sessionCount(group),
      byAgent: Object.fromEntries([...Map.groupBy(group, (row) => row.agentType)].map(([key, items]) =>
        [key, items.reduce((sum, item) => sum + item.totalTokens, 0)])),
    };
  });
  return {
    schemaVersion: 1, deviceId, source: "live_cli", snapshotUpdatedAt: now.toISOString(), timeZone,
    rangeDays: days, indexing,
    summary: { ...bucket(rows), ...streaks(daily) },
    daily,
    byAgent: ranking(rows, (row) => row.agentType, ({ agentType }) => ({ agentType })),
    byModel: ranking(rows, (row) => JSON.stringify([row.agentType, row.model]),
      ({ agentType, model }) => ({ agentType, model })).slice(0, 20),
    byWorkspace: ranking(rows.filter((row) => row.workspacePath), (row) => row.workspacePath,
      ({ workspacePath }) => ({ workspacePath, displayName: workspaceName(workspacePath) || workspacePath }))
      .map(({ cacheHitRate: _rate, ...row }) => row).slice(0, 15),
  };
}
