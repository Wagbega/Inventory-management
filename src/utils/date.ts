/**
 * Standardized local calendar date utilities (YYYY-MM-DD in the station's local timezone).
 * Prevents UTC midnight shifts caused by `new Date().toISOString().split('T')[0]`.
 */

const PURE_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Formats a Date (or date-like string/timestamp) as a local `YYYY-MM-DD` string.
 * Pure `YYYY-MM-DD` strings are returned as-is without UTC re-parsing.
 */
export function getLocalDateString(dateInput?: Date | string | number | null): string {
  if (typeof dateInput === 'string') {
    const trimmed = dateInput.trim();
    if (PURE_DATE_REGEX.test(trimmed)) {
      return trimmed;
    }
  }

  const d =
    dateInput instanceof Date
      ? dateInput
      : dateInput !== undefined && dateInput !== null && dateInput !== ''
      ? new Date(dateInput)
      : new Date();

  const validDate = Number.isNaN(d.getTime()) ? new Date() : d;
  const year = validDate.getFullYear();
  const month = String(validDate.getMonth() + 1).padStart(2, '0');
  const day = String(validDate.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Returns today's date in the device's local timezone (`YYYY-MM-DD`).
 */
export function getLocalTodayDateString(): string {
  return getLocalDateString(new Date());
}

/**
 * Shifts a `YYYY-MM-DD` string by `daysDelta` days in local calendar time.
 */
export function shiftLocalDateString(baseDateStr: string, daysDelta: number): string {
  const normalized = getLocalDateString(baseDateStr);
  const [y, m, d] = normalized.split('-').map(Number);
  const dateObj = new Date(y, (m || 1) - 1, (d || 1) + daysDelta);
  return getLocalDateString(dateObj);
}

/**
 * Returns a local `YYYY-MM-DD` string offset from today by `daysDelta` days.
 */
export function getLocalDateDaysFromToday(daysDelta: number): string {
  const now = new Date();
  const shifted = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysDelta);
  return getLocalDateString(shifted);
}

/**
 * Safely compares whether an ISO timestamp or `YYYY-MM-DD` string falls on `targetLocalDateStr` in local time.
 */
export function isSameLocalDate(
  dateValue: string | undefined | null,
  targetLocalDateStr: string
): boolean {
  if (!dateValue) return false;
  const trimmed = dateValue.trim();
  if (!trimmed) return false;
  if (PURE_DATE_REGEX.test(trimmed)) {
    return trimmed === targetLocalDateStr;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return trimmed.split('T')[0] === targetLocalDateStr;
  }
  return getLocalDateString(parsed) === targetLocalDateStr;
}
