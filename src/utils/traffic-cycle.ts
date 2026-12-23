export interface TrafficCycleState {
  cycleStart: string; // YYYY-MM-DD (UTC+8)
  accumulatedRx: number;
  accumulatedTx: number;
  lastRawRx: number;
  lastRawTx: number;
}

function daysInMonth(year: number, monthZeroBased: number): number {
  return new Date(Date.UTC(year, monthZeroBased + 1, 0)).getUTCDate();
}

export function normalizeResetDay(input: string | number | null | undefined): number {
  const n = Math.round(Number(input));
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(31, n);
}

/**
 * Compute current billing cycle start date (YYYY-MM-DD in UTC+8)
 * based on configured traffic reset day (defaults to 1).
 */
export function getTrafficCycleStartDate(
  resetDayInput: string | number | null | undefined,
  nowDate = new Date()
): string {
  const resetDay = normalizeResetDay(resetDayInput);
  const utc8 = new Date(nowDate.getTime() + 8 * 3600_000);
  const y = utc8.getUTCFullYear();
  const m = utc8.getUTCMonth();
  const d = utc8.getUTCDate();

  const effThisMonth = Math.min(resetDay, daysInMonth(y, m));
  let cy = y;
  let cm = m;
  let cd = effThisMonth;

  if (d < effThisMonth) {
    cm = m - 1;
    if (cm < 0) {
      cm = 11;
      cy = y - 1;
    }
    cd = Math.min(resetDay, daysInMonth(cy, cm));
  }

  return `${cy}-${String(cm + 1).padStart(2, '0')}-${String(cd).padStart(2, '0')}`;
}

export function parseTrafficCycleState(
  rawJson: string | null | undefined,
  resetDayInput: string | number | null | undefined,
  nowDate = new Date()
): TrafficCycleState {
  const expectedStart = getTrafficCycleStartDate(resetDayInput, nowDate);
  try {
    const parsed = JSON.parse(rawJson || '{}') as Partial<TrafficCycleState>;
    if (parsed && parsed.cycleStart === expectedStart) {
      return {
        cycleStart: expectedStart,
        accumulatedRx: Math.max(0, Number(parsed.accumulatedRx || 0)),
        accumulatedTx: Math.max(0, Number(parsed.accumulatedTx || 0)),
        lastRawRx: Math.max(0, Number(parsed.lastRawRx || 0)),
        lastRawTx: Math.max(0, Number(parsed.lastRawTx || 0))
      };
    }
  } catch {
    // ignore malformed json
  }
  return {
    cycleStart: expectedStart,
    accumulatedRx: 0,
    accumulatedTx: 0,
    lastRawRx: 0,
    lastRawTx: 0
  };
}

export function updateTrafficCycleState(
  rawJson: string | null | undefined,
  resetDayInput: string | number | null | undefined,
  rawRxBytes: number,
  rawTxBytes: number,
  nowDate = new Date()
): TrafficCycleState {
  const curRx = Math.max(0, Number(rawRxBytes || 0));
  const curTx = Math.max(0, Number(rawTxBytes || 0));
  const expectedStart = getTrafficCycleStartDate(resetDayInput, nowDate);

  let prev: Partial<TrafficCycleState> | null = null;
  try {
    prev = JSON.parse(rawJson || '{}') as Partial<TrafficCycleState>;
  } catch {
    prev = null;
  }

  if (!prev || prev.cycleStart !== expectedStart) {
    return {
      cycleStart: expectedStart,
      accumulatedRx: 0,
      accumulatedTx: 0,
      lastRawRx: curRx,
      lastRawTx: curTx
    };
  }

  const prevLastRx = Math.max(0, Number(prev.lastRawRx || 0));
  const prevLastTx = Math.max(0, Number(prev.lastRawTx || 0));
  const deltaRx = curRx >= prevLastRx ? curRx - prevLastRx : curRx;
  const deltaTx = curTx >= prevLastTx ? curTx - prevLastTx : curTx;

  return {
    cycleStart: expectedStart,
    accumulatedRx: Math.max(0, Number(prev.accumulatedRx || 0)) + deltaRx,
    accumulatedTx: Math.max(0, Number(prev.accumulatedTx || 0)) + deltaTx,
    lastRawRx: curRx,
    lastRawTx: curTx
  };
}
