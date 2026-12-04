import { format, startOfDay, endOfDay, parseISO, isValid } from 'date-fns';

/**
 * Returns local calendar date formatted as YYYY-MM-DD (WIB / browser local time, never UTC shift).
 */
export function getLocalDateString(input: Date | string = new Date()): string {
  const d = typeof input === 'string' ? new Date(input) : input;
  if (!isValid(d)) return format(new Date(), 'yyyy-MM-dd');
  return format(d, 'yyyy-MM-dd');
}

/**
 * Returns compact local date formatted as YYYYMMDD (for receipt / SPK prefixes).
 */
export function getLocalDateCompact(input: Date | string = new Date()): string {
  const d = typeof input === 'string' ? new Date(input) : input;
  if (!isValid(d)) return format(new Date(), 'yyyyMMdd');
  return format(d, 'yyyyMMdd');
}

/**
 * Returns local calendar bounds [start, end] for a given date.
 */
export function getLocalDayBounds(input: Date | string = new Date()): { start: Date; end: Date } {
  const d = typeof input === 'string' ? parseISO(input) : input;
  const safe = isValid(d) ? d : new Date();
  return {
    start: startOfDay(safe),
    end: endOfDay(safe),
  };
}

/**
 * Checks whether an ISO timestamp belongs to the same local calendar day as referenceDate.
 */
export function isSameLocalCalendarDay(timestampIso: string | undefined | null, referenceDate: Date = new Date()): boolean {
  if (!timestampIso) return false;
  const d = new Date(timestampIso);
  if (!isValid(d)) return false;
  return format(d, 'yyyy-MM-dd') === format(referenceDate, 'yyyy-MM-dd');
}

/**
 * Checks if a YYYY-MM-DD string represents a future local calendar date (> today).
 */
export function isFutureLocalDate(dateStr: string): boolean {
  const clean = dateStr.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return false;
  const today = getLocalDateString(new Date());
  return clean > today;
}

/**
 * Checks if a YYYY-MM-DD string represents a past local calendar date (< today).
 */
export function isPastLocalDate(dateStr: string): boolean {
  const clean = dateStr.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) return false;
  const today = getLocalDateString(new Date());
  return clean < today;
}
