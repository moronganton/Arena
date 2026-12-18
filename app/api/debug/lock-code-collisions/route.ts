import { NextRequest, NextResponse } from "next/server";
import { requireDebugAccess } from "@/lib/debug-auth";
import { prisma } from "@/lib/prisma";
import { getLockTimeFacts, getValidAccessToken, listAllPasscodes } from "@/lib/ttlock";
import { toCetInputValue } from "@/lib/cet";

// Read-only. Lists every current or upcoming access code whose digits are also
// held by ANOTHER entry on the same lock (usually an earlier guest's expired
// code). The lock matches the old entry and refuses the new guest with
// "Expired or not yet effective", so each hit needs a fresh code before the
// guest arrives: Delete it on the reservation, then Generate Extra.
//
// Also reports, per lock, how it keeps time: the timezone offset TTLock has
// configured for it and its live clock compared with real Bratislava time.
// Evidence for the one-hour shift seen on codes created before a clock change.
//
//   GET /api/debug/lock-code-collisions
export async function GET(req: NextRequest) {
  const access = await requireDebugAccess(req);
  if (!access.ok) return access.response;
  const userId = access.userId;

  const now = new Date();
  const live = await prisma.accessCode.findMany({
    where: { isActive: true, validTo: { gt: now }, reservation: { property: { ownerId: userId } } },
    include: { lock: true, reservation: { include: { guest: true, property: { select: { name: true } } } } },
    orderBy: { validFrom: "asc" },
  });

  const accessToken = await getValidAccessToken(userId);
  const onLockCache = new Map<string, Array<{ keyboardPwdId: number; keyboardPwd: string }> | string>();
  const collisions = [];

  for (const c of live) {
    const others = await prisma.accessCode.findMany({
      where: { lockId: c.lockId, code: c.code, id: { not: c.id } },
      include: { reservation: { include: { guest: true } } },
    });

    let onLock: Array<{ keyboardPwdId: number; keyboardPwd: string }> | string = "not checked";
    if (accessToken && c.lock.ttlockId) {
      if (!onLockCache.has(c.lock.ttlockId)) {
        try {
          onLockCache.set(c.lock.ttlockId, await listAllPasscodes(accessToken, c.lock.ttlockId));
        } catch (err) {
          onLockCache.set(c.lock.ttlockId, `could not read lock: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      onLock = onLockCache.get(c.lock.ttlockId)!;
    }
    const lockEntries = Array.isArray(onLock) ? onLock.filter((p) => String(p.keyboardPwd) === c.code) : [];
    const foreignLockEntries = lockEntries.filter((p) => String(p.keyboardPwdId) !== c.ttlockKeyId);

    if (others.length === 0 && foreignLockEntries.length === 0) continue;
    collisions.push({
      property: c.reservation.property.name,
      lock: c.lock.name,
      code: c.code,
      guest: c.reservation.guest.name,
      reservationId: c.reservationId,
      validFrom: c.validFrom,
      validTo: c.validTo,
      ownKeyOnLock: c.ttlockKeyId,
      sameDigitsInStayHQ: others.map((o) => ({
        guest: o.reservation.guest.name,
        validFrom: o.validFrom,
        validTo: o.validTo,
        active: o.isActive,
        ttlockKeyId: o.ttlockKeyId,
      })),
      sameDigitsOnLock: foreignLockEntries,
      lockReadError: typeof onLock === "string" ? onLock : undefined,
    });
  }

  const fmtOffset = (ms: number) => {
    const mins = Math.round(ms / 60000);
    const sign = mins < 0 ? "-" : "+";
    const a = Math.abs(mins);
    return `UTC${sign}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
  };
  const myLocks = await prisma.smartLock.findMany({
    where: { property: { ownerId: userId } },
    select: { name: true, ttlockId: true, isActive: true, checkInTime: true, checkOutTime: true, property: { select: { name: true } } },
  });
  const lockTime = [];
  for (const l of myLocks) {
    const row: Record<string, unknown> = {
      property: l.property.name,
      lock: l.name,
      active: l.isActive,
      checkInTime: l.checkInTime,
      checkOutTime: l.checkOutTime,
    };
    if (!accessToken || !l.ttlockId) {
      row.error = !accessToken ? "TTLock account not connected" : "not linked to a TTLock device";
    } else {
      try {
        const f = await getLockTimeFacts(accessToken, l.ttlockId);
        const serverNow = Date.now();
        row.timezoneConfigured = f.timezoneRawOffsetMs != null ? fmtOffset(f.timezoneRawOffsetMs) : "not reported";
        row.bratislavaNow = toCetInputValue(new Date(serverNow));
        if (f.lockClockMs != null) {
          row.lockClockRawMs = f.lockClockMs;
          row.lockClockAsBratislavaTime = toCetInputValue(new Date(f.lockClockMs));
          row.lockClockDriftSeconds = Math.round((f.lockClockMs - serverNow) / 1000);
        } else {
          row.lockClockError = f.lockClockError;
        }
        row.hasGateway = f.hasGateway === 1;
        row.batteryPercent = f.electricQuantity;
      } catch (err) {
        row.error = err instanceof Error ? err.message : String(err);
      }
    }
    lockTime.push(row);
  }

  return NextResponse.json({
    lockTime,
    checked: live.length,
    collisions: collisions.length,
    fix: "For each: open the reservation, Delete the code, then Generate Extra — the new code will avoid every PIN on that lock. Send the guest the new code.",
    items: collisions,
  });
}
