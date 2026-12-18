// When a guest's door code is valid.
//
// Base window: the lock's check-in time on the arrival day until its check-out
// time on the departure day, in the property's own time zone.
//
// Clock-change rule: TTLock appears to convert a code's times using the UTC
// offset in force when the code is SENT, not the one on the stay's own dates.
// A code sent in summer for a winter stay then lands an hour late on the lock
// (seen on 28 Nov and 9 Dec 2026). So when the UTC offset at the moment the
// code is sent differs from the offset at check-in or at check-out - the code
// crosses a daylight-saving change - the window is widened by a buffer on both
// sides, which covers a one-hour shift in either direction. Every other stay
// gets the exact times.

const DEFAULT_ZONE = "Europe/Berlin";
export const CLOCK_CHANGE_BUFFER_MINUTES = 60;

// A property's time zone for lock purposes. Properties created before the
// setting mattered default to "UTC"; those keep the CET/CEST behaviour they
// have always had rather than silently moving an hour.
export function lockTimeZone(propertyTimezone?: string | null): string {
  if (!propertyTimezone || propertyTimezone === "UTC") return DEFAULT_ZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: propertyTimezone });
    return propertyTimezone;
  } catch {
    return DEFAULT_ZONE;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function zoneParts(at: Date, timeZone: string) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  const parts = f.formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour") % 24, minute: get("minute"), second: get("second") };
}

// Minutes the zone is ahead of UTC at this instant.
export function utcOffsetMinutes(at: Date, timeZone: string): number {
  const p = zoneParts(at, timeZone);
  return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - at.getTime()) / 60000);
}

// A wall-clock time in the zone → UTC instant (settles DST boundaries).
function wallClockToUtc(y: number, mo: number, d: number, h: number, mi: number, timeZone: string): Date {
  const naive = Date.UTC(y, mo - 1, d, h, mi);
  let ts = naive - utcOffsetMinutes(new Date(naive), timeZone) * 60000;
  ts = naive - utcOffsetMinutes(new Date(ts), timeZone) * 60000;
  return new Date(ts);
}

// The calendar day a stored stay date means. Booking dates are stored as UTC
// midnight ("2026-12-10" → 2026-12-10T00:00Z); read those as-is so zones west
// of UTC don't slip a day. Anything else is read in the property's zone.
function stayDay(date: Date, timeZone: string) {
  if (date.getUTCHours() === 0 && date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0) {
    return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
  }
  return zoneParts(date, timeZone);
}

export function stayDateAt(date: Date, timeStr: string, timeZone: string): Date {
  const [h, m] = timeStr.split(":").map(Number);
  if (!Number.isFinite(h)) throw new Error(`Invalid lock time "${timeStr}"`);
  const d = stayDay(date, timeZone);
  return wallClockToUtc(d.year, d.month, d.day, h, m || 0, timeZone);
}

export type CodeWindow = { validFrom: Date; validTo: Date; widened: boolean };

export function codeWindowForStay(p: {
  checkIn: Date;
  checkOut: Date;
  checkInTime: string;
  checkOutTime: string;
  timeZone: string;
  now?: Date;
  bufferMinutes?: number;
}): CodeWindow {
  const now = p.now ?? new Date();
  const buffer = (p.bufferMinutes ?? CLOCK_CHANGE_BUFFER_MINUTES) * 60000;
  const validFrom = stayDateAt(p.checkIn, p.checkInTime, p.timeZone);
  const validTo = stayDateAt(p.checkOut, p.checkOutTime, p.timeZone);
  const sentOffset = utcOffsetMinutes(now, p.timeZone);
  const widened =
    utcOffsetMinutes(validFrom, p.timeZone) !== sentOffset || utcOffsetMinutes(validTo, p.timeZone) !== sentOffset;
  return widened
    ? { validFrom: new Date(validFrom.getTime() - buffer), validTo: new Date(validTo.getTime() + buffer), widened }
    : { validFrom, validTo, widened };
}
