import { NextRequest, NextResponse } from "next/server";
import { requireDebugAccess } from "@/lib/debug-auth";
import { prisma } from "@/lib/prisma";
import { getValidAccessToken, listAllPasscodes } from "@/lib/ttlock";

// Read-only. Lists every current or upcoming access code whose digits are also
// held by ANOTHER entry on the same lock (usually an earlier guest's expired
// code). The lock matches the old entry and refuses the new guest with
// "Expired or not yet effective", so each hit needs a fresh code before the
// guest arrives: Delete it on the reservation, then Generate Extra.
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

  return NextResponse.json({
    checked: live.length,
    collisions: collisions.length,
    fix: "For each: open the reservation, Delete the code, then Generate Extra — the new code will avoid every PIN on that lock. Send the guest the new code.",
    items: collisions,
  });
}
