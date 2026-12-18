import { chooseFreeCode } from "./access-code-pick";
import { codeWindowForStay, lockTimeZone } from "./code-window";
import crypto from "crypto";
import { prisma } from "@/lib/prisma";

const BASE_URL = process.env.TTLOCK_BASE_URL || "https://euapi.ttlock.com";
const CLIENT_ID = process.env.TTLOCK_CLIENT_ID || "";
const CLIENT_SECRET = process.env.TTLOCK_CLIENT_SECRET || "";

interface TTLockTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
}

interface TTLockLock {
  lockId: number;
  lockName: string;
  lockAlias: string;
  electricQuantity?: number; // battery level %
}

interface TTLockPasscode {
  keyboardPwdId: number;
  keyboardPwd: string;
}

// Get OAuth token from TTLock (requires a user's credentials linked to the account)
export async function getTTLockToken(
  username: string,
  password: string
): Promise<TTLockTokenResponse & { refresh_token: string; uid?: number }> {
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    grant_type: "password",
    username,
    password: md5(password), // TTLock requires MD5 hashed password
  });

  const res = await fetch(`${BASE_URL}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });

  if (!res.ok) throw new Error(`TTLock auth failed: ${res.status}`);
  const data = await res.json();
  // TTLock returns HTTP 200 with an errcode on invalid credentials
  if (!data.access_token) {
    throw new Error(data.errmsg || data.error_description || `TTLock login failed (code ${data.errcode ?? "unknown"})`);
  }
  return data;
}

// Link a TTLock account to a StayHQ user: authenticate and store tokens
export async function connectTTLockAccount(userId: string, username: string, password: string) {
  const token = await getTTLockToken(username, password);

  const account = await prisma.tTLockAccount.upsert({
    where: { userId },
    create: {
      userId,
      username,
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresAt: new Date(Date.now() + token.expires_in * 1000),
      ttlockUid: token.uid ?? null,
    },
    update: {
      username,
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      expiresAt: new Date(Date.now() + token.expires_in * 1000),
      ttlockUid: token.uid ?? null,
    },
  });

  return account;
}

// Get a valid access token for a user, refreshing it if expired.
// Returns null if the user has not connected a TTLock account.
export async function getValidAccessToken(userId: string): Promise<string | null> {
  const account = await prisma.tTLockAccount.findUnique({ where: { userId } });
  if (!account) return null;

  // Still valid for at least 5 more minutes
  if (account.expiresAt.getTime() > Date.now() + 5 * 60 * 1000) {
    return account.accessToken;
  }

  // Refresh
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    grant_type: "refresh_token",
    refresh_token: account.refreshToken,
  });

  const res = await fetch(`${BASE_URL}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });

  const data = await res.json();
  if (!data.access_token) {
    // Refresh failed — user needs to reconnect
    console.error("TTLock token refresh failed:", data);
    return null;
  }

  await prisma.tTLockAccount.update({
    where: { userId },
    data: {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || account.refreshToken,
      expiresAt: new Date(Date.now() + data.expires_in * 1000),
    },
  });

  return data.access_token;
}

// List all locks for an account
export async function listTTLocks(accessToken: string): Promise<TTLockLock[]> {
  const params = new URLSearchParams({
    clientId: CLIENT_ID,
    accessToken,
    pageNo: "1",
    pageSize: "100",
    date: Date.now().toString(),
  });

  const res = await fetch(`${BASE_URL}/v3/lock/list?${params}`);
  if (!res.ok) throw new Error(`Failed to list locks: ${res.status}`);
  const data = await res.json();
  return data.list || [];
}

// Generate a custom passcode for a reservation
export async function createPasscode(
  accessToken: string,
  lockId: string,
  passcode: string,
  validFrom: Date,
  validTo: Date,
  name?: string
): Promise<TTLockPasscode> {
  const params = new URLSearchParams({
    clientId: CLIENT_ID,
    accessToken,
    lockId,
    keyboardPwdType: "3", // 3 = custom, 4 = periodic
    keyboardPwd: passcode,
    startDate: validFrom.getTime().toString(),
    endDate: validTo.getTime().toString(),
    // 2 = push to the lock through the gateway NOW. Without this the API
    // creates a cloud-only record that the app happily lists but the physical
    // keypad rejects — the lock only learns the code when a phone later syncs
    // it over Bluetooth. change/delete already route via gateway (changeType/
    // deleteType 2); creation must too or freshly generated PINs don't open
    // the door.
    addType: "2",
    date: Date.now().toString(),
  });
  // Passcode name shown in the TTLock app (e.g. the guest's name).
  // Keep letters (incl. accents), digits, spaces, hyphens, apostrophes; strip emoji/symbols.
  if (name) {
    const safeName = name.replace(/[^\p{L}\p{N}\s'-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 20);
    if (safeName) params.set("keyboardPwdName", safeName);
  }

  const res = await fetch(`${BASE_URL}/v3/keyboardPwd/add`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });

  if (!res.ok) throw new Error(`Failed to create passcode: ${res.status}`);
  const data = await res.json();
  // Success responses contain keyboardPwdId and may omit errcode entirely;
  // failure responses contain a non-zero errcode.
  if (!data.keyboardPwdId) {
    throw new Error(`TTLock error ${data.errcode ?? "?"}: ${data.errmsg || JSON.stringify(data)}`);
  }
  return { keyboardPwdId: data.keyboardPwdId, keyboardPwd: passcode };
}

// List passcodes currently on a lock (used to find codes we lost track of)
export async function listPasscodes(
  accessToken: string,
  lockId: string
): Promise<Array<{ keyboardPwdId: number; keyboardPwd: string }>> {
  const params = new URLSearchParams({
    clientId: CLIENT_ID,
    accessToken,
    lockId,
    pageNo: "1",
    pageSize: "100",
    date: Date.now().toString(),
  });

  const res = await fetch(`${BASE_URL}/v3/lock/listKeyboardPwd?${params}`);
  if (!res.ok) throw new Error(`Failed to list passcodes: ${res.status}`);
  const data = await res.json();
  return data.list || [];
}

// Every passcode on a lock, across all pages (listPasscodes reads only the
// first 100, and a busy lock keeps a season's worth of expired guest codes).
export async function listAllPasscodes(
  accessToken: string,
  lockId: string
): Promise<Array<{ keyboardPwdId: number; keyboardPwd: string }>> {
  const all: Array<{ keyboardPwdId: number; keyboardPwd: string }> = [];
  for (let pageNo = 1; pageNo <= 50; pageNo++) {
    const params = new URLSearchParams({
      clientId: CLIENT_ID,
      accessToken,
      lockId,
      pageNo: String(pageNo),
      pageSize: "100",
      date: Date.now().toString(),
    });
    const res = await fetch(`${BASE_URL}/v3/lock/listKeyboardPwd?${params}`);
    if (!res.ok) throw new Error(`Failed to list passcodes: ${res.status}`);
    const data = await res.json();
    if (data.errcode && data.errcode !== 0) {
      throw new Error(`TTLock list error ${data.errcode}: ${data.errmsg || "unknown"}`);
    }
    const list = data.list || [];
    all.push(...list);
    if (list.length < 100 || (data.pages && pageNo >= data.pages)) break;
  }
  return all;
}

// Read-only facts about how a lock keeps time, for diagnosing validity windows
// that are off by an hour. Only harmless fields are returned: the raw detail
// response also carries the lock's keys (lockData, aesKeyStr, adminPwd...),
// which must never leave the server.
export async function getLockTimeFacts(
  accessToken: string,
  lockId: string
): Promise<{
  lockAlias?: string;
  timezoneRawOffsetMs?: number;
  hasGateway?: number;
  electricQuantity?: number;
  lockClockMs?: number;
  lockClockError?: string;
}> {
  const params = new URLSearchParams({ clientId: CLIENT_ID, accessToken, lockId, date: Date.now().toString() });

  const res = await fetch(`${BASE_URL}/v3/lock/detail?${params}`);
  if (!res.ok) throw new Error(`Failed to read lock detail: ${res.status}`);
  const d = await res.json();
  if (d.errcode && d.errcode !== 0) throw new Error(`TTLock detail error ${d.errcode}: ${d.errmsg || "unknown"}`);

  const facts: Awaited<ReturnType<typeof getLockTimeFacts>> = {
    lockAlias: typeof d.lockAlias === "string" ? d.lockAlias : undefined,
    timezoneRawOffsetMs: typeof d.timezoneRawOffset === "number" ? d.timezoneRawOffset : undefined,
    hasGateway: typeof d.hasGateway === "number" ? d.hasGateway : undefined,
    electricQuantity: typeof d.electricQuantity === "number" ? d.electricQuantity : undefined,
  };

  // The lock's own clock, read live through the gateway.
  try {
    const q = await fetch(`${BASE_URL}/v3/lock/queryDate?${params}`);
    const qd = await q.json();
    if (typeof qd.date === "number") facts.lockClockMs = qd.date;
    else facts.lockClockError = `TTLock queryDate error ${qd.errcode ?? q.status}: ${qd.errmsg || "no date returned"}`;
  } catch (err) {
    facts.lockClockError = err instanceof Error ? err.message : String(err);
  }
  return facts;
}

export type TTLockRecord = {
  recordId: number;
  lockId: number;
  recordType: number;
  recordTypeFromLock?: number;
  success: number;
  username?: string;
  keyboardPwd?: string;
  lockDate: number;
  serverDate?: number;
};

// Unlock records the TTLock cloud holds for a lock (it keeps 6 months), oldest
// pages first as TTLock returns them. Read-only.
export async function listLockRecords(
  accessToken: string,
  lockId: string,
  startDate: number,
  endDate: number
): Promise<TTLockRecord[]> {
  const all: TTLockRecord[] = [];
  for (let pageNo = 1; pageNo <= 200; pageNo++) {
    const params = new URLSearchParams({
      clientId: CLIENT_ID,
      accessToken,
      lockId,
      startDate: String(startDate),
      endDate: String(endDate),
      pageNo: String(pageNo),
      pageSize: "200",
      date: Date.now().toString(),
    });
    const res = await fetch(`${BASE_URL}/v3/lockRecord/list?${params}`);
    if (!res.ok) throw new Error(`Failed to list lock records: ${res.status}`);
    const data = await res.json();
    if (data.errcode && data.errcode !== 0) {
      throw new Error(`TTLock records error ${data.errcode}: ${data.errmsg || "unknown"}`);
    }
    const list: TTLockRecord[] = data.list || [];
    all.push(...list);
    if (list.length < 200 || (data.pages && pageNo >= data.pages)) break;
  }
  return all;
}

// Generic read-only TTLock call for diagnostics/exports. Returns the parsed
// JSON or throws on HTTP/TTLock errors. Callers are responsible for never
// passing secret fields (lockData, noKeyPwd, aesKeyStr...) onward.
export async function ttlockRead(
  accessToken: string,
  path: string,
  params: Record<string, string>,
  method: "GET" | "POST" = "GET"
): Promise<Record<string, unknown>> {
  const qs = new URLSearchParams({ clientId: CLIENT_ID, accessToken, ...params, date: Date.now().toString() });
  const res =
    method === "GET"
      ? await fetch(`${BASE_URL}${path}?${qs}`)
      : await fetch(`${BASE_URL}${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: qs.toString(),
        });
  if (!res.ok) throw new Error(`TTLock ${path}: HTTP ${res.status}`);
  const data = await res.json();
  if (data && typeof data.errcode === "number" && data.errcode !== 0) {
    throw new Error(`TTLock ${path}: ${data.errcode} ${data.errmsg || ""}`.trim());
  }
  return data;
}

// Every item of a paged TTLock list endpoint (pageSize 200).
export async function ttlockReadAll(
  accessToken: string,
  path: string,
  params: Record<string, string>,
  maxPages = 100
): Promise<Record<string, unknown>[]> {
  const all: Record<string, unknown>[] = [];
  for (let pageNo = 1; pageNo <= maxPages; pageNo++) {
    const d = await ttlockRead(accessToken, path, { ...params, pageNo: String(pageNo), pageSize: "200" });
    const list = (d.list as Record<string, unknown>[]) || [];
    all.push(...list);
    const pages = typeof d.pages === "number" ? d.pages : 0;
    if (list.length < 200 || (pages && pageNo >= pages)) break;
  }
  return all;
}

// Change the validity period of an existing passcode (requires a gateway)
export async function changePasscodePeriod(
  accessToken: string,
  lockId: string,
  keyboardPwdId: string,
  validFrom: Date,
  validTo: Date
): Promise<void> {
  const params = new URLSearchParams({
    clientId: CLIENT_ID,
    accessToken,
    lockId,
    keyboardPwdId,
    startDate: validFrom.getTime().toString(),
    endDate: validTo.getTime().toString(),
    changeType: "2", // 2 = via gateway
    date: Date.now().toString(),
  });

  const res = await fetch(`${BASE_URL}/v3/keyboardPwd/change`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });

  if (!res.ok) throw new Error(`Failed to change passcode period: HTTP ${res.status}`);
  const data = await res.json();
  if (data.errcode && data.errcode !== 0) {
    throw new Error(`TTLock change error ${data.errcode}: ${data.errmsg || "unknown"}`);
  }
}

// Delete a passcode
export async function deletePasscode(
  accessToken: string,
  lockId: string,
  keyboardPwdId: string
): Promise<void> {
  const params = new URLSearchParams({
    clientId: CLIENT_ID,
    accessToken,
    lockId,
    keyboardPwdId,
    deleteType: "2", // 2 = delete from lock
    date: Date.now().toString(),
  });

  const res = await fetch(`${BASE_URL}/v3/keyboardPwd/delete`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });

  if (!res.ok) throw new Error(`Failed to delete passcode: HTTP ${res.status}`);
  // TTLock returns HTTP 200 with an errcode on failure
  const data = await res.json();
  if (data.errcode !== 0) {
    throw new Error(`TTLock delete error ${data.errcode}: ${data.errmsg || "unknown"}`);
  }
}

// Picks a 4-digit code that no code on this lock has ever used — expired ones
// included. Old guests' codes stay on the lock as an audit trail, and a lock
// that holds an expired entry with the same digits rejects the new guest
// ("Expired or not yet effective"). See lib/access-code-pick.ts.
//
// Checks both StayHQ's records and what is physically on the lock, so codes
// added by hand in the TTLock app are avoided as well.
async function pickUnusedCode(lockId: string, ttlockId: string | null, accessToken: string | null): Promise<string> {
  const rows = await prisma.accessCode.findMany({ where: { lockId }, select: { code: true } });
  const taken = new Set(rows.map((r) => r.code));
  if (accessToken && ttlockId) {
    try {
      for (const p of await listAllPasscodes(accessToken, ttlockId)) taken.add(String(p.keyboardPwd));
    } catch (err) {
      console.error(`[codes] could not read passcodes on lock ${ttlockId}; avoiding StayHQ's own codes only:`, err);
    }
  }
  return chooseFreeCode(taken);
}

// Main function: generate code + save to DB + email guest.
// lockError is set (and the code still saved) when the code could not be
// pushed to the physical lock — the caller must surface this to the host
// rather than treat the call as a plain success, since a code that only
// exists in StayHQ's database will not open the door.
export async function generateAccessCode(params: {
  lockId: string;
  reservationId: string;
  validFrom: Date;
  validTo: Date;
  accessToken?: string;
}): Promise<{ code: string; lockError: string | null }> {
  const lock = await prisma.smartLock.findUnique({
    where: { id: params.lockId },
    include: { property: { select: { ownerId: true } } },
  });
  if (!lock) throw new Error("Lock not found");

  const reservation = await prisma.reservation.findUnique({
    where: { id: params.reservationId },
    include: { guest: true, property: true },
  });
  if (!reservation) throw new Error("Reservation not found");

  // Get an access token: either passed in, or from the owner's linked TTLock account
  const accessToken =
    params.accessToken || (await getValidAccessToken(lock.property.ownerId));

  const code = await pickUnusedCode(params.lockId, lock.ttlockId, accessToken);
  let ttlockKeyId: string | undefined;
  let lockError: string | null = null;

  // If TTLock is connected, push to the physical lock
  if (accessToken && lock.ttlockId) {
    try {
      const result = await createPasscode(
        accessToken,
        lock.ttlockId,
        code,
        params.validFrom,
        params.validTo,
        reservation.guest.name
      );
      ttlockKeyId = result.keyboardPwdId.toString();
    } catch (err) {
      lockError = err instanceof Error ? err.message : String(err);
      console.error("TTLock API error (code saved locally only):", err);
    }
  } else if (!accessToken) {
    lockError = "TTLock account not connected — code was NOT pushed to the lock";
  } else if (!lock.ttlockId) {
    lockError = "This lock is not linked to a TTLock device";
  }

  const _accessCode = await prisma.accessCode.create({
    data: {
      code,
      ttlockKeyId,
      validFrom: params.validFrom,
      validTo: params.validTo,
      lockId: params.lockId,
      reservationId: params.reservationId,
    },
  });

  console.log(`[codes] access code generated for reservation ${params.reservationId}: ${code} (valid ${params.validFrom.toISOString()} to ${params.validTo.toISOString()})${lockError ? ` — LOCK PUSH FAILED: ${lockError}` : ""}`);

  return { code, lockError };
}

// Generate access codes for every active lock on a property (used on new reservations)
export async function autoGenerateCodesForReservation(
  reservationId: string,
  propertyId: string
): Promise<{ codes: string[]; errors: string[] }> {
  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    include: { property: { select: { timezone: true } } },
  });
  if (!reservation) return { codes: [], errors: ["Reservation not found"] };
  const timeZone = lockTimeZone(reservation.property.timezone);

  const locks = await prisma.smartLock.findMany({
    where: { propertyId, isActive: true },
  });
  console.log(`[codes] property ${propertyId}: found ${locks.length} active lock(s) for reservation ${reservationId}`);

  const codes: string[] = [];
  const errors: string[] = [];
  for (const lock of locks) {
    try {
      const { validFrom, validTo, widened } = codeWindowForStay({
        checkIn: reservation.checkIn,
        checkOut: reservation.checkOut,
        checkInTime: lock.checkInTime,
        checkOutTime: lock.checkOutTime,
        timeZone,
      });
      if (widened) console.log(`[codes] reservation ${reservationId}: code crosses a clock change, window widened by 1h each side`);
      const { code, lockError } = await generateAccessCode({
        lockId: lock.id,
        reservationId,
        validFrom,
        validTo,
      });
      codes.push(code);
      if (lockError) errors.push(`Lock ${lock.name}: ${lockError}`);
    } catch (err) {
      errors.push(`Lock ${lock.name}: ${err instanceof Error ? err.message : String(err)}`);
      console.error(`Auto code generation failed for lock ${lock.id}:`, err);
    }
  }
  return { codes, errors };
}

// Deactivate all access codes for a reservation and remove them from the physical locks.
// Returns a report so failures can be surfaced instead of hidden.
// Remove one code from the physical lock. Returns an error string to surface to
// the host, or null on success. A code that simply isn't on the lock counts as
// success — there is nothing left to remove.
async function removeCodeFromLock(
  code: { id: string; code: string; ttlockKeyId: string | null; lock: { ttlockId: string | null; name: string } },
  accessToken: string | null
): Promise<string | null> {
  if (!code.lock.ttlockId) return null; // not a physical lock

  if (!accessToken) {
    return `Code ${code.code}: TTLock account not connected — code was NOT removed from the lock`;
  }

  try {
    let keyId = code.ttlockKeyId;
    if (!keyId) {
      const onLock = await listPasscodes(accessToken, code.lock.ttlockId);
      const match = onLock.find((p) => p.keyboardPwd === code.code);
      keyId = match ? String(match.keyboardPwdId) : null;
    }
    if (keyId) {
      await deletePasscode(accessToken, code.lock.ttlockId, keyId);
    }
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Failed to delete passcode ${code.id} from lock:`, err);
    return `Code ${code.code} on "${code.lock.name}": ${msg}`;
  }
}

// Delete ONE code: remove it from the door, then drop the record.
//
// The record is kept when the lock push fails. Deleting it anyway would hide a
// PIN that still opens the door — the host would believe it was revoked while
// the guest could still walk in.
export async function deleteAccessCode(
  accessCodeId: string,
  ownerId: string
): Promise<{ deleted: boolean; lockError: string | null }> {
  const code = await prisma.accessCode.findFirst({
    where: { id: accessCodeId, reservation: { property: { ownerId } } },
    include: { lock: true },
  });
  if (!code) throw new Error("Access code not found");

  const accessToken = await getValidAccessToken(ownerId);
  const lockError = await removeCodeFromLock(code, accessToken);
  if (lockError) return { deleted: false, lockError };

  await prisma.accessCode.delete({ where: { id: code.id } });
  console.log(`[codes] access code ${code.code} deleted for reservation ${code.reservationId}`);
  return { deleted: true, lockError: null };
}

export async function revokeAccessCodesForReservation(reservationId: string, ownerId: string) {
  const codes = await prisma.accessCode.findMany({
    where: { reservationId, isActive: true },
    include: { lock: true },
  });
  if (codes.length === 0) return { revoked: 0, lockErrors: [] as string[] };

  const accessToken = await getValidAccessToken(ownerId);
  const lockErrors: string[] = [];

  for (const code of codes) {
    const lockError = await removeCodeFromLock(code, accessToken);
    if (lockError) lockErrors.push(lockError);
    // Deactivated either way: a cancelled stay must never leave a code the host
    // believes is live, and any lock failure is reported back to them.
    await prisma.accessCode.update({ where: { id: code.id }, data: { isActive: false } });
  }

  return { revoked: codes.length, lockErrors };
}

// Push one code's new validity window to the physical lock. Returns an error
// string to surface to the host, or null on success. Shared by the whole-stay
// update (dates changed on the booking) and the per-code edit (early check-in /
// late check-out for a single door).
async function applyCodePeriodOnLock(
  code: { id: string; code: string; ttlockKeyId: string | null; lock: { ttlockId: string | null; name: string } },
  accessToken: string | null,
  validFrom: Date,
  validTo: Date,
  guestName?: string
): Promise<string | null> {
  if (!code.lock.ttlockId) return null; // not a physical lock — DB update is enough

  if (!accessToken) {
    return `Code ${code.code}: TTLock account not connected — validity was NOT updated on the lock`;
  }

  try {
    let keyId = code.ttlockKeyId;
    if (!keyId) {
      const onLock = await listPasscodes(accessToken, code.lock.ttlockId);
      const match = onLock.find((p) => p.keyboardPwd === code.code);
      keyId = match ? String(match.keyboardPwdId) : null;
      if (keyId) {
        await prisma.accessCode.update({ where: { id: code.id }, data: { ttlockKeyId: keyId } });
      }
    }
    if (!keyId) {
      return `Code ${code.code}: not found on lock "${code.lock.name}" — validity not updated`;
    }

    try {
      await changePasscodePeriod(accessToken, code.lock.ttlockId, keyId, validFrom, validTo);
    } catch (err) {
      // TTLock error -3008: a passcode never used on the lock can't be changed.
      // Workaround: delete it and re-create the same digits with the new period.
      if (err instanceof Error && err.message.includes("-3008")) {
        await deletePasscode(accessToken, code.lock.ttlockId, keyId);
        const recreated = await createPasscode(
          accessToken,
          code.lock.ttlockId,
          code.code,
          validFrom,
          validTo,
          guestName
        );
        await prisma.accessCode.update({
          where: { id: code.id },
          data: { ttlockKeyId: String(recreated.keyboardPwdId) },
        });
      } else {
        throw err;
      }
    }
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Failed to update passcode period for ${code.id}:`, err);
    return `Code ${code.code} on "${code.lock.name}": ${msg}`;
  }
}

// Change the validity window of ONE existing code — an early check-in or a late
// check-out normally affects a single door, not the whole stay.
export async function updateAccessCodeValidity(
  accessCodeId: string,
  ownerId: string,
  validFrom: Date,
  validTo: Date
): Promise<{ ok: boolean; lockError: string | null }> {
  const code = await prisma.accessCode.findFirst({
    where: { id: accessCodeId, reservation: { property: { ownerId } } },
    include: { lock: true, reservation: { include: { guest: true } } },
  });
  if (!code) throw new Error("Access code not found");

  const accessToken = await getValidAccessToken(ownerId);
  const lockError = await applyCodePeriodOnLock(
    code,
    accessToken,
    validFrom,
    validTo,
    code.reservation.guest.name
  );

  // Keep StayHQ in step with the lock even when the push failed, so the record
  // reflects what the host asked for and the error is reported rather than
  // silently discarded.
  await prisma.accessCode.update({
    where: { id: code.id },
    data: { validFrom, validTo },
  });

  return { ok: lockError === null, lockError };
}

// The booking's dates changed: move every active code to the new stay, on
// the physical locks and in the database. checkIn/checkOut are stay DATES —
// each code gets its own lock's check-in / check-out time on those days, the
// same window a new booking gets. (Passing bare dates through used to leave
// codes on a midnight-to-midnight window that died around 01:00 on the night
// before checkout.)
export async function updateAccessCodePeriodsForReservation(
  reservationId: string,
  ownerId: string,
  checkIn: Date,
  checkOut: Date
): Promise<string[]> {
  const codes = await prisma.accessCode.findMany({
    where: { reservationId, isActive: true },
    include: { lock: true },
  });
  if (codes.length === 0) return [];

  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    include: { guest: true, property: { select: { timezone: true } } },
  });
  const timeZone = lockTimeZone(reservation?.property.timezone);

  const accessToken = await getValidAccessToken(ownerId);
  const lockErrors: string[] = [];

  for (const code of codes) {
    // Recomputed now: the code is re-sent to the lock at this moment, so the
    // clock-change rule judges against today's offset.
    const { validFrom, validTo } = codeWindowForStay({
      checkIn,
      checkOut,
      checkInTime: code.lock.checkInTime,
      checkOutTime: code.lock.checkOutTime,
      timeZone,
    });
    const lockError = await applyCodePeriodOnLock(
      code,
      accessToken,
      validFrom,
      validTo,
      reservation?.guest.name
    );
    if (lockError) {
      lockErrors.push(lockError);
      continue; // leave the stored window alone when the lock rejected the change
    }
    await prisma.accessCode.update({
      where: { id: code.id },
      data: { validFrom, validTo },
    });
  }

  return lockErrors;
}

// Simple MD5 for TTLock (they require this)
function md5(str: string): string {
  return crypto.createHash("md5").update(str).digest("hex");
}
