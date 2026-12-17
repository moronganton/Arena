import { NextRequest, NextResponse } from "next/server";
import { requireDebugAccess } from "@/lib/debug-auth";
import { prisma } from "@/lib/prisma";
import { getValidAccessToken, ttlockRead, ttlockReadAll } from "@/lib/ttlock";
import { classifyAttempt, type KnownCode } from "@/lib/lock-attempts";

// Read-only: everything the TTLock cloud exposes for the host's locks over the
// last 6 months, joined to host24 reservations, as one JSON download.
//
// Secrets never leave the server: no PINs (failed attempts are reduced to a
// category such as "first digit missing"), no super passcode (noKeyPwd), no
// lock keys, no card/fingerprint numbers, no MAC addresses, no e-mails. Guest
// names ARE included - this is the host's own record of who had access - both
// for host24 codes (from the reservation) and hand-made ones (TTLock name).
//
//   GET /api/debug/ttlock-full-export
export const maxDuration = 300;

const DAY = 86400000;
const pick = (o: Record<string, unknown>, keys: string[]) =>
  Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
const iso = (v: unknown) => (typeof v === "number" && v > 0 ? new Date(v).toISOString() : null);
const maskName = (v: unknown) => (typeof v === "string" && v.includes("@") ? "app account" : v ?? null);
const phonePrefix = (p: string | null) => {
  const m = (p ?? "").replace(/[\s()-]/g, "").match(/^(?:\+|00)(\d{1,3})/);
  return m ? `+${m[1]}` : null;
};

export async function GET(req: NextRequest) {
  const access = await requireDebugAccess(req);
  if (!access.ok) return access.response;
  const userId = access.userId;

  const accessToken = await getValidAccessToken(userId);
  if (!accessToken) return NextResponse.json({ error: "TTLock account not connected" }, { status: 400 });

  let apiCalls = 0;
  const call = async <T,>(label: string, errors: string[], fn: () => Promise<T>): Promise<T | null> => {
    apiCalls++;
    try {
      return await fn();
    } catch (err) {
      errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  const end = Date.now();
  const start = end - 183 * DAY;
  const locks = await prisma.smartLock.findMany({
    where: { property: { ownerId: userId } },
    select: {
      id: true, name: true, ttlockId: true, isActive: true, checkInTime: true, checkOutTime: true,
      property: { select: { name: true, timezone: true } },
    },
  });

  const out: Record<string, unknown[]> = { locks: [], gateways: [], passcodes: [], ekeys: [], fingerprints: [], cards: [], records: [] };
  const globalErrors: string[] = [];

  const gws = await call("gateway/list", globalErrors, () => ttlockReadAll(accessToken, "/v3/gateway/list", { orderBy: "1" }));
  for (const g of gws ?? []) {
    out.gateways.push(pick(g, ["gatewayId", "gatewayName", "gatewayVersion", "networkName", "lockNum", "isOnline"]));
  }

  for (const lock of locks) {
    if (!lock.ttlockId) continue;
    const id = lock.ttlockId;
    const errors: string[] = [];
    const L = { lockId: id };

    const detail = await call("lock/detail", errors, () => ttlockRead(accessToken, "/v3/lock/detail", L));
    const extra = await call("lock/getExtraSetting", errors, () =>
      ttlockRead(accessToken, "/v3/lock/getExtraSetting", { ...L, type: "0" }, "POST"));
    const working = await call("lock/getWorkingMode", errors, () =>
      ttlockRead(accessToken, "/v3/lock/getWorkingMode", L, "POST"));
    const passage = await call("lock/getPassageModeConfiguration", errors, () =>
      ttlockRead(accessToken, "/v3/lock/getPassageModeConfiguration", L));
    const battery = await call("lock/queryElectricQuantity", errors, () =>
      ttlockRead(accessToken, "/v3/lock/queryElectricQuantity", L));
    const openState = await call("lock/queryOpenState", errors, () => ttlockRead(accessToken, "/v3/lock/queryOpenState", L));
    const clock = await call("lock/queryDate", errors, () => ttlockRead(accessToken, "/v3/lock/queryDate", L));
    const lockGws = await call("gateway/listByLock", errors, () => ttlockRead(accessToken, "/v3/gateway/listByLock", L));
    const pwds = (await call("lock/listKeyboardPwd", errors, () =>
      ttlockReadAll(accessToken, "/v3/lock/listKeyboardPwd", { ...L, orderBy: "1" }))) ?? [];
    const keys = (await call("lock/listKey", errors, () =>
      ttlockReadAll(accessToken, "/v3/lock/listKey", { ...L, orderBy: "1" }))) ?? [];
    const fps = (await call("fingerprint/list", errors, () =>
      ttlockReadAll(accessToken, "/v3/fingerprint/list", { ...L, orderBy: "1" }))) ?? [];
    const cards = (await call("identityCard/list", errors, () =>
      ttlockReadAll(accessToken, "/v3/identityCard/list", { ...L, orderBy: "1" }))) ?? [];
    const recs = (await call("lockRecord/list", errors, () =>
      ttlockReadAll(accessToken, "/v3/lockRecord/list", { ...L, startDate: String(start), endDate: String(end) }))) ?? [];

    // host24's own codes for this lock, with their reservation and guest facts.
    const h24 = await prisma.accessCode.findMany({
      where: { lockId: lock.id },
      select: {
        code: true, ttlockKeyId: true, validFrom: true, validTo: true, isActive: true, sentToGuest: true, sentAt: true, createdAt: true,
        reservation: {
          select: {
            id: true, status: true, source: true, checkIn: true, checkOut: true, adults: true, children: true,
            totalAmount: true, currency: true, createdAt: true, guest: { select: { name: true, language: true, phone: true } },
          },
        },
      },
    });
    const resFacts = (r: (typeof h24)[number]["reservation"]) => ({
      reservationRef: r.id.slice(-8),
      guestName: r.guest.name,
      status: r.status,
      channel: r.source,
      checkIn: r.checkIn.toISOString().slice(0, 10),
      checkOut: r.checkOut.toISOString().slice(0, 10),
      nights: Math.round((r.checkOut.getTime() - r.checkIn.getTime()) / DAY),
      guests: r.adults + r.children,
      total: r.totalAmount,
      currency: r.currency,
      bookedAt: r.createdAt.toISOString(),
      leadTimeDays: Math.round((r.checkIn.getTime() - r.createdAt.getTime()) / DAY),
      guestLanguage: r.guest.language,
      guestPhonePrefix: phonePrefix(r.guest.phone),
    });

    const known: KnownCode[] = [
      ...h24.map((c) => ({ code: c.code, validFrom: c.validFrom.getTime(), validTo: c.validTo.getTime() })),
      ...pwds
        .filter((p) => typeof p.keyboardPwd === "string")
        .map((p) => ({
          code: String(p.keyboardPwd),
          validFrom: typeof p.startDate === "number" && p.startDate > 0 ? p.startDate : 0,
          validTo: typeof p.endDate === "number" && p.endDate > 0 ? p.endDate : Number.MAX_SAFE_INTEGER,
        })),
    ];
    const h24ForDigits = (digits: string, at: number) => {
      const same = h24.filter((c) => c.code === digits);
      return (
        same.find((c) => at >= c.validFrom.getTime() && at <= c.validTo.getTime()) ??
        same
          .map((c) => ({ c, gap: Math.min(Math.abs(at - c.validFrom.getTime()), Math.abs(at - c.validTo.getTime())) }))
          .filter((x) => x.gap <= DAY)
          .sort((a, b) => a.gap - b.gap)[0]?.c
      );
    };

    const d = detail ?? {};
    const lockTimeSec = typeof extra?.unauthorizedAttemptAlertLockTime === "number" ? extra.unauthorizedAttemptAlertLockTime : null;
    out.locks.push({
      property: lock.property.name,
      lock: lock.name,
      host24: { active: lock.isActive, checkInTime: lock.checkInTime, checkOutTime: lock.checkOutTime, propertyTimezone: lock.property.timezone },
      detail: {
        ...pick(d, [
          "lockAlias", "modelNum", "hardwareRevision", "firmwareRevision", "electricQuantity", "featureValue",
          "timezoneRawOffset", "autoLockTime", "lockSound", "soundVolume", "hasGateway", "privacyLock",
          "tamperAlert", "resetButton", "openDirection", "passageMode", "passageModeAutoUnlock",
        ]),
        initialisedAt: iso(d.date),
      },
      unauthorizedAttemptSettings: extra
        ? pick(extra, [
            "unauthorizedAttemptAlertFlag", "unauthorizedAttemptAlertCount", "unauthorizedAttemptAlertLockTime",
            "unauthorizedAttemptAlertPwd", "unauthorizedAttemptAlertCard", "unauthorizedAttemptAlertFingerprint",
          ])
        : null,
      workingMode: working ? pick(working, ["workingMode", "cyclicConfig"]) : null,
      passageModeConfig: passage ? pick(passage, ["passageMode", "cyclicConfig", "autoUnlock"]) : null,
      live: {
        battery: battery?.electricQuantity ?? null,
        openState: openState ? ({ 0: "locked", 1: "unlocked", 2: "unknown" } as Record<number, string>)[openState.state as number] ?? openState.state : null,
        clockDriftSeconds: typeof clock?.date === "number" ? Math.round((clock.date - Date.now()) / 1000) : null,
      },
      gatewaySignal: ((lockGws?.list as Record<string, unknown>[]) ?? []).map((g) => ({
        gatewayName: g.gatewayName, rssi: g.rssi, rssiUpdatedAt: iso(g.rssiUpdateDate),
      })),
      counts: { passcodesOnLock: pwds.length, ekeys: keys.length, fingerprints: fps.length, cards: cards.length, records: recs.length },
      errors,
    });

    // Passcodes on the lock: no digits; host24 ones carry their reservation.
    const uses = new Map<string, { ok: number; fail: number; first: number; last: number }>();
    for (const r of recs) {
      if (typeof r.keyboardPwd !== "string" || r.recordType !== 4) continue;
      const u = uses.get(r.keyboardPwd) ?? { ok: 0, fail: 0, first: Infinity, last: 0 };
      if (r.success === 1) {
        u.ok++;
        u.first = Math.min(u.first, r.lockDate as number);
        u.last = Math.max(u.last, r.lockDate as number);
      } else u.fail++;
      uses.set(r.keyboardPwd, u);
    }
    for (const p of pwds) {
      const digits = String(p.keyboardPwd ?? "");
      const mine = h24.find((c) => c.ttlockKeyId === String(p.keyboardPwdId)) ?? h24.find((c) => c.code === digits && Math.abs(c.validFrom.getTime() - (p.startDate as number)) < DAY);
      const u = uses.get(digits);
      out.passcodes.push({
        lock: lock.name,
        keyboardPwdId: p.keyboardPwdId,
        name: mine ? mine.reservation.guest.name : maskName(p.keyboardPwdName),
        createdVia: mine ? "host24" : "TTLock app (by hand)",
        codeLength: digits.length || null,
        keyboardPwdType: p.keyboardPwdType,
        isCustom: p.isCustom,
        validFrom: iso(p.startDate),
        validTo: iso(p.endDate),
        createdAt: iso(p.sendDate),
        createdBy: maskName(p.senderUsername),
        host24: mine
          ? { ...resFacts(mine.reservation), codeCreatedAt: mine.createdAt.toISOString(), sentToGuestAt: mine.sentAt?.toISOString() ?? null, stillActive: mine.isActive }
          : null,
        usage6m: u ? { entries: u.ok, failedWithThisCode: u.fail, firstUse: iso(u.first === Infinity ? 0 : u.first), lastUse: iso(u.last) } : { entries: 0, failedWithThisCode: 0 },
      });
    }

    for (const k of keys) {
      out.ekeys.push({
        lock: lock.name,
        keyName: maskName(k.keyName),
        keyStatus: k.keyStatus,
        isAdmin: k.keyRight === 1,
        remoteUnlockEnabled: k.remoteEnable === 1,
        validFrom: iso(k.startDate),
        validTo: iso(k.endDate),
        sentAt: iso(k.date),
      });
    }
    for (const f of fps) {
      out.fingerprints.push({
        lock: lock.name, name: maskName(f.fingerprintName), type: f.fingerprintType,
        validFrom: iso(f.startDate), validTo: iso(f.endDate), createdAt: iso(f.createDate),
      });
    }
    for (const c of cards) {
      out.cards.push({
        lock: lock.name, name: maskName(c.cardName), type: c.cardType,
        validFrom: iso(c.startDate), validTo: iso(c.endDate), createdAt: iso(c.createDate),
      });
    }

    // Every record, oldest first, with the lockout state of the keypad.
    recs.sort((a, b) => (a.lockDate as number) - (b.lockDate as number));
    let lockedUntil = 0;
    for (const r of recs) {
      const at = r.lockDate as number;
      const digits = typeof r.keyboardPwd === "string" ? r.keyboardPwd : null;
      const duringLockout = at <= lockedUntil;
      if (r.recordType === 48) lockedUntil = at + (lockTimeSec ?? 300) * 1000;
      const mine = digits ? h24ForDigits(digits, at) : undefined;
      const isPasscode = r.recordType === 4;
      out.records.push({
        lock: lock.name,
        recordId: r.recordId,
        at: iso(at),
        uploadedAt: iso(r.serverDate),
        uploadDelaySeconds: typeof r.serverDate === "number" ? Math.round(((r.serverDate as number) - at) / 1000) : null,
        recordType: r.recordType,
        recordTypeFromLock: r.recordTypeFromLock ?? null,
        subRecordType: r.subRecordType ?? null,
        success: r.success === 1,
        who: mine ? "guest" : digits && r.success !== 1 ? "unknown digits" : maskName(r.username),
        attempt: isPasscode && r.success !== 1 ? classifyAttempt(digits, at, known) : null,
        keypadLockedAtTheTime: isPasscode && r.success !== 1 ? duringLockout : null,
        host24: mine ? resFacts(mine.reservation) : null,
      });
    }
  }

  const body = JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      window: { from: new Date(start).toISOString(), to: new Date(end).toISOString() },
      ttlockApiCalls: apiCalls,
      errors: globalErrors,
      ...out,
    },
    null,
    1
  );
  return new NextResponse(body, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="ttlock-full-export-${new Date().toISOString().slice(0, 10)}.json"`,
      "Cache-Control": "no-store",
    },
  });
}
