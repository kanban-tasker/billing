// The legacy providers can return seconds, milliseconds, or an ISO date.
export function parseProviderPeriodEnd(value: unknown): Date | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }

  if (typeof value === 'number') {
    const milliseconds = value > 10_000_000_000 ? value : value * 1000;
    const date = new Date(milliseconds);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }

    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && /^\d+$/.test(trimmed)) {
      return parseProviderPeriodEnd(numeric);
    }

    // SQLite CURRENT_TIMESTAMP omits the UTC offset. Use the same interpretation
    // as SQLite's julianday() even on a developer machine outside UTC.
    const timestamp = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(trimmed)
      ? trimmed.replace(' ', 'T') + 'Z' : trimmed;
    const date = new Date(timestamp);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  return null;
}
