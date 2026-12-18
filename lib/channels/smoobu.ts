import { prisma } from "@/lib/prisma";
import { cityTaxFromPriceDetails } from "@/lib/booking-city-tax";
import {
  autoGenerateCodesForReservation,
  revokeAccessCodesForReservation,
  updateAccessCodePeriodsForReservation,
} from "@/lib/ttlock";
import { processIncomingMessage } from "@/lib/ai";

interface SmoobuBooking {
  id: number;
  type?: string; // "cancellation" when cancelled
  arrival: string; // YYYY-MM-DD
  departure: string;
  apartment?: { id: number; name: string };
  channel?: { id: number; name: string }; // e.g. "Booking.com", "Airbnb", "Direct booking"
  "guest-name"?: string;
  firstname?: string;
  lastname?: string;
  email?: string;
  phone?: string;
  adults?: number;
  children?: number;
  price?: number;
  currency?: string;
  notice?: string;
  // Extra charges as text, one per line - e.g. "DPH - EUR 23.14\r\nmestská daň - EUR 30".
  "price-details"?: string | null;
  // Only present on a fraction of bookings in practice (confirmed: 6 of 22 on
  // a real account) - Smoobu appears to backfill it sometime after the
  // booking first appears, not at creation. Captured for observability only;
  // see platformCommissionSeenAt on Reservation.
  "commission-included"?: number | null;
}

import {
  SMOOBU_BASE_URL,
  SmoobuCredential,
  HMAC_VARIANTS,
  buildHeaders,
  smoobuFetch,
  syncSmoobuMessagesForReservation,
} from "@/lib/channels/smoobu-core";

// Verify credentials and store them. Tries the legacy schemes and all HMAC
// canonicalization variants; keeps whichever Smoobu accepts.
export async function connectSmoobu(userId: string, apiKey: string, label?: string) {
  const secret = apiKey.trim();
  const lbl = (label || "").trim();

  const candidates: SmoobuCredential[] = [
    { scheme: "apikey", value: secret },
    { scheme: "bearer", value: secret },
  ];
  if (lbl) {
    // HMAC (label = key id, secret = signing key) — the current Smoobu scheme
    for (let i = 0; i < HMAC_VARIANTS.length; i++) {
      candidates.push({ scheme: "hmac", value: secret, keyId: lbl, variant: i });
    }
    candidates.push(
      { scheme: "apikey", value: lbl },
      { scheme: "basic", value: Buffer.from(`${lbl}:${secret}`).toString("base64") },
    );
  }

  const attempts: string[] = [];
  for (const cred of candidates) {
    try {
      const res = await fetch(`${SMOOBU_BASE_URL}/me`, {
        headers: { ...buildHeaders(cred, "GET", "/me"), "Cache-Control": "no-cache" },
      });
      if (res.ok) {
        const stored = JSON.stringify(cred);
        return prisma.smoobuAccount.upsert({
          where: { userId },
          create: { userId, apiKey: stored },
          update: { apiKey: stored },
        });
      }
      attempts.push(`${cred.scheme}${cred.scheme === "hmac" ? `-v${cred.variant}` : ""}: HTTP ${res.status}`);
    } catch (err) {
      attempts.push(`${cred.scheme}: ${err instanceof Error ? err.message : "failed"}`);
    }
  }

  throw new Error(
    `Smoobu rejected the credentials (tried ${candidates.length} auth methods: ${attempts.join("; ")}). ` +
    `Make sure you pasted BOTH the Label (usr_live_...) and the Secret from Smoobu's token dialog.`
  );
}

// List apartments for the mapping screen
export async function listSmoobuApartments(userId: string): Promise<Array<{ id: string; name: string }>> {
  const account = await prisma.smoobuAccount.findUnique({ where: { userId } });
  if (!account) throw new Error("Smoobu account not connected");

  const data = await smoobuFetch(account.apiKey, "/apartments");
  const list = data.apartments || data || [];
  return list.map((a: { id: number; name: string }) => ({ id: String(a.id), name: a.name }));
}

function mapSource(b: SmoobuBooking): string {
  const name = (b.channel?.name || "").toLowerCase();
  if (name.includes("booking")) return "BOOKING";
  if (name.includes("airbnb")) return "AIRBNB";
  if (name.includes("vrbo") || name.includes("homeaway")) return "VRBO";
  if (name.includes("expedia")) return "EXPEDIA";
  return "DIRECT";
}

// Pull bookings from Smoobu and sync into StayHQ (same behavior as Beds24 sync)
export async function syncSmoobuBookings(userId: string): Promise<{
  imported: number;
  updated: number;
  cancelled: number;
  errors: string[];
}> {
  const account = await prisma.smoobuAccount.findUnique({ where: { userId } });
  if (!account) throw new Error("Smoobu account not connected");
  const automationEnabled = account.automationEnabled;

  const mappings = await prisma.channelConfig.findMany({
    where: { channel: "SMOOBU", property: { ownerId: userId } },
    include: { property: true },
  });
  if (mappings.length === 0) {
    throw new Error("No properties mapped to Smoobu yet. Map them first.");
  }
  const mappingByApartment = new Map(mappings.map((m) => [m.listingId, m]));

  // Apartment currency lookup (bookings are priced in the apartment's currency)
  const currencyByApartment: Record<string, string> = {};
  try {
    for (const m of mappings) {
      if (!m.listingId) continue;
      const detail = await smoobuFetch(account.apiKey, `/apartments/${m.listingId}`);
      const cur = detail?.currency || detail?.location?.currency;
      if (cur) currencyByApartment[m.listingId] = String(cur).toUpperCase();
    }
  } catch (err) {
    console.error("Could not fetch Smoobu apartment currencies:", err);
  }

  const from = new Date(Date.now() - 90 * 86400000).toISOString().split("T")[0];
  const to = new Date(Date.now() + 540 * 86400000).toISOString().split("T")[0];

  const result = { imported: 0, updated: 0, cancelled: 0, errors: [] as string[] };
  console.log(`[smoobu-sync] starting for user ${userId}, automationEnabled=${automationEnabled}`);

  let page = 1;
  let pageCount = 1;
  while (page <= Math.min(pageCount, 20)) {
    const data = await smoobuFetch(
      account.apiKey,
      `/reservations?from=${from}&to=${to}&page=${page}&pageSize=100&showCancellation=true`
    );
    pageCount = data.page_count || 1;
    const bookings: SmoobuBooking[] = data.bookings || [];

    for (const b of bookings) {
      try {
        const mapping = mappingByApartment.get(String(b.apartment?.id ?? ""));
        if (!mapping) continue; // apartment not mapped to StayHQ

        const isCancelled = (b.type || "").toLowerCase().includes("cancel");
        const status = isCancelled ? "CANCELLED" : "CONFIRMED";
        const externalId = `smoobu-${b.id}`;

        const guestName =
          b["guest-name"] ||
          `${b.firstname || ""} ${b.lastname || ""}`.trim() ||
          "Guest";
        let guestEmail = b.email || undefined;
        let guestPhone = b.phone || undefined;

        // Channel bookings sometimes omit contact data in the list response —
        // the reservation detail usually has it (incl. Booking.com relay email)
        if (!guestEmail && !isCancelled) {
          try {
            const detail = await smoobuFetch(account.apiKey, `/reservations/${b.id}`);
            guestEmail = detail?.email || guestEmail;
            guestPhone = detail?.phone || guestPhone;
          } catch (err) {
            console.error(`[smoobu-sync] could not fetch detail for booking ${b.id}:`, err);
          }
        }
        const bookingCurrency =
          b.currency?.toUpperCase() ||
          currencyByApartment[mapping.listingId!] ||
          mapping.property.currency;

        const existing = await prisma.reservation.findFirst({ where: { externalId } });

        if (!existing) {
          if (isCancelled) continue;

          let guest = guestEmail
            ? await prisma.guest.findFirst({ where: { email: guestEmail } })
            : null;
          if (!guest) {
            guest = await prisma.guest.create({
              data: { name: guestName, email: guestEmail, phone: guestPhone },
            });
          }

          const reservation = await prisma.reservation.create({
            data: {
              externalId,
              confirmationCode: String(b.id),
              propertyId: mapping.propertyId,
              guestId: guest.id,
              checkIn: new Date(b.arrival),
              checkOut: new Date(b.departure),
              adults: b.adults ?? 1,
              children: b.children ?? 0,
              totalAmount: b.price ?? undefined,
              currency: bookingCurrency,
              source: mapSource(b),
              status,
              specialRequests: b.notice || undefined,
              cityTaxAmount: cityTaxFromPriceDetails(b["price-details"]) ?? undefined,
              // First observation, if Smoobu already has it at creation time -
              // the more common case per the sample is it appears later, via
              // the update branch below.
              ...(b["commission-included"] != null
                ? { platformCommission: b["commission-included"], platformCommissionSeenAt: new Date() }
                : {}),
            },
          });
          result.imported++;

          if (automationEnabled) {
            const gen = await autoGenerateCodesForReservation(reservation.id, mapping.propertyId);
            console.log(
              `[smoobu-sync] booking ${b.id}: generated ${gen.codes.length} code(s)` +
              (gen.errors.length ? `, errors: ${gen.errors.join("; ")}` : "")
            );
          }
        } else {
          const checkIn = new Date(b.arrival);
          const checkOut = new Date(b.departure);
          const datesChanged =
            existing.checkIn.getTime() !== checkIn.getTime() ||
            existing.checkOut.getTime() !== checkOut.getTime();
          const becameCancelled = isCancelled && existing.status !== "CANCELLED";

          await prisma.reservation.update({
            where: { id: existing.id },
            data: {
              status,
              checkIn,
              checkOut,
              adults: b.adults ?? existing.adults,
              children: b.children ?? existing.children,
              totalAmount: b.price ?? existing.totalAmount,
              currency: bookingCurrency,
              // Refreshed whenever Smoobu sends price details, so a modified
              // booking (more guests, more nights) carries the new figure.
              // This also fills it in for stays imported before it existed.
              ...(b["price-details"] != null ? { cityTaxAmount: cityTaxFromPriceDetails(b["price-details"]) } : {}),
              // Stamp platformCommissionSeenAt only the FIRST time this goes
              // from null to populated - that timestamp is what makes the
              // delay measurable later. A value Smoobu already had is just
              // refreshed in case it revises the figure, without resetting
              // when it was first observed.
              ...(b["commission-included"] != null
                ? existing.platformCommission == null
                  ? { platformCommission: b["commission-included"], platformCommissionSeenAt: new Date() }
                  : { platformCommission: b["commission-included"] }
                : {}),
            },
          });

          // Backfill guest contact data if we have it now but didn't before
          if (guestEmail || guestPhone) {
            const guest = await prisma.guest.findUnique({ where: { id: existing.guestId } });
            if (guest && (!guest.email || !guest.phone)) {
              await prisma.guest.update({
                where: { id: guest.id },
                data: {
                  email: guest.email || guestEmail,
                  phone: guest.phone || guestPhone,
                },
              });
            }
          }

          if (becameCancelled) {
            await revokeAccessCodesForReservation(existing.id, userId);
            result.cancelled++;
          } else if (datesChanged && !isCancelled) {
            await updateAccessCodePeriodsForReservation(existing.id, userId, checkIn, checkOut);
            result.updated++;
          } else {
            result.updated++;
          }
        }
      } catch (err) {
        result.errors.push(`Booking ${b.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (bookings.length === 0) break;
    page++;
  }

  // Sync guest messages for current and upcoming stays (guest replies from
  // Booking.com/Airbnb land in Smoobu; pull them into the unified inbox)
  try {
    const recentReservations = await prisma.reservation.findMany({
      where: {
        property: { ownerId: userId },
        externalId: { startsWith: "smoobu-" },
        status: { not: "CANCELLED" },
        checkOut: { gte: new Date(Date.now() - 7 * 86400000) },
      },
      select: { id: true, externalId: true },
      orderBy: { checkIn: "asc" },
      take: 20,
    });
    for (const r of recentReservations) {
      const newIds = await syncSmoobuMessagesForReservation(userId, r);
      if (newIds.length > 0) {
        console.log(`[smoobu-sync] imported ${newIds.length} new guest message(s) for ${r.externalId}`);
        // One reply per message (yesterday's behavior). Notifications/health
        // still fire per message inside processIncomingMessage.
        for (const id of newIds) {
          try {
            await processIncomingMessage(id);
          } catch (err) {
            console.error(`[smoobu-sync] AI processing failed for message ${id}:`, err);
          }
        }
      }
    }
  } catch (err) {
    console.error("[smoobu-sync] message sync failed:", err);
  }

  await prisma.channelConfig.updateMany({
    where: { channel: "SMOOBU", property: { ownerId: userId } },
    data: { lastSyncAt: new Date() },
  });

  return result;
}

// Pull new guest messages from Smoobu for one user's recent reservations and
// run each through the AI. Shared by the background cron and the Messages tab's
// on-load refresh, so new messages appear without waiting for a webhook or for
// the host to open a specific thread.
export async function syncUserSmoobuMessages(
  userId: string,
  limit = 60
): Promise<{ checked: number; newMessages: number }> {
  const account = await prisma.smoobuAccount.findUnique({ where: { userId } });
  if (!account) return { checked: 0, newMessages: 0 };

  const cutoff = new Date(Date.now() - 7 * 86400000);
  const reservations = await prisma.reservation.findMany({
    where: {
      property: { ownerId: userId },
      externalId: { startsWith: "smoobu-" },
      status: { not: "CANCELLED" },
      checkOut: { gte: cutoff },
    },
    select: { id: true, externalId: true },
    orderBy: { checkIn: "asc" },
    take: limit,
  });

  let checked = 0;
  let newMessages = 0;
  for (const r of reservations) {
    checked++;
    try {
      const newIds = await syncSmoobuMessagesForReservation(userId, r);
      for (const id of newIds) {
        await processIncomingMessage(id);
        newMessages++;
      }
    } catch (err) {
      console.error(`[sync-messages] ${r.externalId} failed:`, err);
    }
  }
  return { checked, newMessages };
}
