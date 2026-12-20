import { prisma } from "@/lib/prisma";
import { quoteCityTax } from "@/lib/city-tax";
import { cityTaxPaymentUrl, formatMoney } from "@/lib/city-tax-link";
import { lockTimeZone } from "@/lib/code-window";
import { deliverAiMessage } from "@/lib/ai";

// The City tax page's follow-up view: who owes city tax, how urgently, and
// whether they've been reminded. Nobody is on site to stop a guest leaving
// without paying, so the point is to catch them while a reminder still
// works - during the stay, before checkout.

export type StayBucket = "leavingSoon" | "inHouse" | "upcoming" | "leftUnpaid";

// Calendar-day buckets in the property's own time zone. checkIn/checkOut are
// "YYYY-MM-DD" stay dates; today likewise.
export function bucketForStay(checkIn: string, checkOut: string, today: string): StayBucket {
  if (checkIn > today) return "upcoming";
  if (checkOut < today) return "leftUnpaid";
  const tomorrow = addDays(today, 1);
  return checkOut === today || checkOut === tomorrow ? "leavingSoon" : "inHouse";
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
}

function todayIn(timeZone: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

const LINK_MARKER = "/pay/city-tax/";

export interface OverviewStay {
  reservationId: string;
  guest: string;
  property: string;
  checkIn: string;
  checkOut: string;
  daysUntilCheckout: number;
  amountCents: number;
  currency: string;
  description: string;
  bucket: StayBucket;
  paid: boolean;
  openedPaymentPage: boolean;
  remindersSent: number;
  lastReminderAt: string | null;
  paymentUrl: string;
}

export async function buildCityTaxOverview(userId: string, appUrl: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { cityTaxTrackFrom: true } });
  const trackFrom = user?.cityTaxTrackFrom ?? null;
  const horizon = new Date(Date.now() + 8 * 86400000);
  const floor = trackFrom ?? new Date(Date.now() - 180 * 86400000);

  const reservations = await prisma.reservation.findMany({
    where: {
      property: { ownerId: userId },
      status: { not: "CANCELLED" },
      checkIn: { lte: horizon },
      checkOut: { gte: floor },
    },
    include: {
      guest: { select: { name: true } },
      property: true,
      cityTaxCharges: { select: { status: true, amountCents: true, currency: true, paidAt: true } },
    },
    orderBy: { checkOut: "asc" },
    take: 500,
  });

  // When a payment link last went to each guest - any outbound message that
  // carried it (templates, reminders, a pasted link).
  const ids = reservations.map((r) => r.id);
  const linkMessages = ids.length
    ? await prisma.message.findMany({
        where: { reservationId: { in: ids }, direction: "OUTBOUND", body: { contains: LINK_MARKER } },
        select: { reservationId: true, createdAt: true },
      })
    : [];
  const reminders = new Map<string, { count: number; last: Date }>();
  for (const m of linkMessages) {
    if (!m.reservationId) continue;
    const cur = reminders.get(m.reservationId);
    reminders.set(m.reservationId, {
      count: (cur?.count ?? 0) + 1,
      last: !cur || m.createdAt > cur.last ? m.createdAt : cur.last,
    });
  }

  const stays: OverviewStay[] = [];
  for (const r of reservations) {
    const quote = quoteCityTax(r.property, r);
    if (!quote || quote.amountCents <= 0) continue;
    const tz = lockTimeZone(r.property.timezone);
    const today = todayIn(tz);
    const checkIn = r.checkIn.toISOString().slice(0, 10);
    const checkOut = r.checkOut.toISOString().slice(0, 10);
    const paid = r.cityTaxCharges.some((c) => c.status === "PAID");
    const rem = reminders.get(r.id);
    stays.push({
      reservationId: r.id,
      guest: r.guest.name,
      property: r.property.name,
      checkIn,
      checkOut,
      daysUntilCheckout: daysBetween(today, checkOut),
      amountCents: quote.amountCents,
      currency: quote.currency,
      description: quote.description,
      bucket: bucketForStay(checkIn, checkOut, today),
      paid,
      openedPaymentPage: r.cityTaxCharges.some((c) => c.status === "PENDING"),
      remindersSent: rem?.count ?? 0,
      lastReminderAt: rem?.last.toISOString() ?? null,
      paymentUrl: cityTaxPaymentUrl(r.id, appUrl),
    });
  }

  const unpaid = stays.filter((s) => !s.paid);
  const pick = (b: StayBucket) => unpaid.filter((s) => s.bucket === b);
  const sum = (list: OverviewStay[]) => list.reduce((a, s) => a + s.amountCents, 0);
  const finished = stays.filter((s) => s.bucket === "leftUnpaid" || (s.paid && s.checkOut < new Date().toISOString().slice(0, 10)));
  const finishedPaid = finished.filter((s) => s.paid).length;
  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);
  const collectedThisMonth = reservations
    .flatMap((r) => r.cityTaxCharges)
    .filter((c) => c.status === "PAID" && c.paidAt && c.paidAt >= monthStart)
    .reduce((a, c) => a + c.amountCents, 0);

  return {
    trackFrom: trackFrom ? trackFrom.toISOString().slice(0, 10) : null,
    currency: stays[0]?.currency ?? "EUR",
    leavingSoon: pick("leavingSoon"),
    inHouse: pick("inHouse"),
    upcoming: stays.filter((s) => s.bucket === "upcoming"),
    leftUnpaid: pick("leftUnpaid").sort((a, b) => b.checkOut.localeCompare(a.checkOut)),
    totals: {
      leavingSoonCents: sum(pick("leavingSoon")),
      inHouseCents: sum(pick("inHouse")) + sum(pick("leavingSoon")),
      inHouseCount: pick("inHouse").length + pick("leavingSoon").length,
      leftUnpaidCents: sum(pick("leftUnpaid")),
      collectedThisMonthCents: collectedThisMonth,
      paymentRate: finished.length ? Math.round((finishedPaid / finished.length) * 100) : null,
      finishedStays: finished.length,
    },
  };
}

// A short, friendly reminder with the amount and permanent link, sent the
// same way as any message to the guest (booking channel + e-mail).
export async function sendCityTaxReminder(reservationId: string, appUrl: string): Promise<{ channelDelivered: boolean }> {
  const r = await prisma.reservation.findUniqueOrThrow({
    where: { id: reservationId },
    include: { guest: { select: { name: true } }, property: true, cityTaxCharges: { where: { status: "PAID" }, take: 1 } },
  });
  if (r.cityTaxCharges.length > 0) throw new Error("This stay's city tax is already paid.");
  const quote = quoteCityTax(r.property, r);
  if (!quote || quote.amountCents <= 0) throw new Error("No city tax is due for this stay.");

  const firstName = r.guest.name.trim().split(/\s+/)[0] || "there";
  const title = (r.property.cityTaxTitle || "City tax").toLowerCase();
  const amount = formatMoney(quote.amountCents, quote.currency);
  const body =
    `Hello ${firstName},\n\n` +
    `a friendly reminder that the ${title} for your stay at ${r.property.name} (${amount}) is not paid yet. ` +
    `It is required by the city and is not included in your booking price.\n\n` +
    `You can pay it securely by card here: ${cityTaxPaymentUrl(r.id, appUrl)}\n\n` +
    `Thank you!`;

  const message = await prisma.message.create({
    data: { body, direction: "OUTBOUND", channel: "PLATFORM", isRead: true, reservationId },
  });
  const channelDelivered = await deliverAiMessage(message.id);
  return { channelDelivered };
}

export async function setCityTaxTrackFrom(userId: string, day: string | null): Promise<void> {
  if (day !== null && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("Use a date like 2026-12-21.");
  await prisma.user.update({
    where: { id: userId },
    data: { cityTaxTrackFrom: day ? new Date(`${day}T00:00:00Z`) : null },
  });
}
