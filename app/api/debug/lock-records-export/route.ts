import { NextRequest, NextResponse } from "next/server";
import { requireDebugAccess } from "@/lib/debug-auth";
import { prisma } from "@/lib/prisma";
import { getValidAccessToken, listLockRecords } from "@/lib/ttlock";

// Read-only CSV export of every lock record TTLock still holds (its cloud keeps
// 6 months), for usage statistics: arrival times, entries per day, failures.
//
// Each record is linked to the host24 reservation whose code it used, so
// arrival can be measured against the check-in date. PIN digits and guest
// names are deliberately left out — permanent owner/staff codes are still live
// and must not travel around in a spreadsheet. Guest entries are identified by
// reservation; codes host24 didn't issue keep their TTLock name ("anton").
//
//   GET /api/debug/lock-records-export            -> last 6 months, CSV download
//   GET /api/debug/lock-records-export?days=30    -> shorter window

const RECORD_TYPES: Record<number, string> = {
  1: "unlock by app", 4: "unlock by passcode", 7: "unlock by IC card", 8: "unlock by fingerprint",
  10: "unlock by mechanical key", 11: "lock by app", 12: "unlock by gateway", 29: "force on lock",
  30: "door sensor closed", 31: "door sensor open", 32: "open from inside", 34: "lock by passcode",
  44: "tamper alert", 45: "auto lock", 46: "unlock by unlock key", 47: "lock by lock key",
  48: "system locked (too many invalid attempts)", 55: "remote control", 63: "auto unlock (passage mode)",
  64: "door unclosed alarm", 65: "failed to unlock", 66: "failed to lock", 92: "admin passcode unlock",
};

function validZone(tz: string | null | undefined): string {
  if (!tz || tz === "UTC") return "Europe/Berlin";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return "Europe/Berlin";
  }
}

function localParts(ms: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short",
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const hour = String(Number(get("hour")) % 24).padStart(2, "0");
  return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${hour}:${get("minute")}:${get("second")}`, weekday: get("weekday") };
}

function csvCell(v: unknown): string {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function GET(req: NextRequest) {
  const access = await requireDebugAccess(req);
  if (!access.ok) return access.response;
  const userId = access.userId;

  const days = Math.min(Math.max(Number(new URL(req.url).searchParams.get("days")) || 183, 1), 183);
  const endDate = Date.now();
  const startDate = endDate - days * 86400000;

  const accessToken = await getValidAccessToken(userId);
  if (!accessToken) return NextResponse.json({ error: "TTLock account not connected" }, { status: 400 });

  const locks = await prisma.smartLock.findMany({
    where: { property: { ownerId: userId } },
    select: { id: true, name: true, ttlockId: true, property: { select: { name: true, timezone: true } } },
  });

  const header = [
    "property", "lock", "recordId", "localDate", "localTime", "weekday", "utc",
    "recordType", "recordTypeLabel", "success", "who", "reservationRef",
    "checkInDate", "checkOutDate", "nights", "codeValidFromLocal", "codeValidToLocal",
    "dayOfStay", "timeZone",
  ];
  const rows: string[] = [header.join(",")];
  const errors: string[] = [];

  for (const lock of locks) {
    if (!lock.ttlockId) continue;
    const tz = validZone(lock.property.timezone);
    let records;
    try {
      records = await listLockRecords(accessToken, lock.ttlockId, startDate, endDate);
    } catch (err) {
      errors.push(`${lock.name}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    // Every code host24 issued on this lock, to attribute records to stays.
    const codes = await prisma.accessCode.findMany({
      where: { lockId: lock.id },
      select: {
        code: true, validFrom: true, validTo: true,
        reservation: { select: { id: true, checkIn: true, checkOut: true } },
      },
    });

    records.sort((a, b) => a.lockDate - b.lockDate);
    for (const r of records) {
      const lp = localParts(r.lockDate, tz);
      // App users are identified by their account e-mail; keep that out of the file.
      let who = r.username ? (r.username.includes("@") ? "app user" : `manual: ${r.username}`) : "";
      let match: (typeof codes)[number] | undefined;
      if (r.keyboardPwd) {
        const same = codes.filter((c) => c.code === String(r.keyboardPwd));
        // The code whose window contains the entry wins; otherwise the nearest
        // one within a day (attempts just before/after the window).
        match =
          same.find((c) => r.lockDate >= c.validFrom.getTime() && r.lockDate <= c.validTo.getTime()) ??
          same
            .map((c) => ({
              c,
              gap: Math.min(Math.abs(r.lockDate - c.validFrom.getTime()), Math.abs(r.lockDate - c.validTo.getTime())),
            }))
            .filter((x) => x.gap <= 86400000)
            .sort((a, b) => a.gap - b.gap)[0]?.c;
        if (match) who = "guest";
      }
      const res = match?.reservation;
      const checkIn = res ? res.checkIn.toISOString().slice(0, 10) : "";
      const checkOut = res ? res.checkOut.toISOString().slice(0, 10) : "";
      const nights = res ? Math.round((res.checkOut.getTime() - res.checkIn.getTime()) / 86400000) : "";
      const dayOfStay = res
        ? Math.round((Date.parse(`${lp.date}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / 86400000)
        : "";
      const vf = match ? localParts(match.validFrom.getTime(), tz) : null;
      const vt = match ? localParts(match.validTo.getTime(), tz) : null;

      rows.push(
        [
          lock.property.name, lock.name, r.recordId, lp.date, lp.time, lp.weekday,
          new Date(r.lockDate).toISOString(), r.recordType, RECORD_TYPES[r.recordType] ?? "",
          r.success === 1 ? "yes" : "no", who, res ? res.id.slice(-8) : "",
          checkIn, checkOut, nights,
          vf ? `${vf.date} ${vf.time.slice(0, 5)}` : "", vt ? `${vt.date} ${vt.time.slice(0, 5)}` : "",
          dayOfStay, tz,
        ].map(csvCell).join(",")
      );
    }
  }

  if (errors.length) rows.push(`# errors: ${errors.join(" | ")}`);
  const stamp = new Date().toISOString().slice(0, 10);
  return new NextResponse(rows.join("\n") + "\n", {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="lock-records-${stamp}.csv"`,
      "Cache-Control": "no-store",
    },
  });
}
