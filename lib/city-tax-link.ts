import crypto from "crypto";
import { prisma } from "@/lib/prisma";
import { expireCheckoutSession, quoteCityTax, stripeConfigured } from "@/lib/city-tax";

// A permanent, per-stay city tax payment link for guest messages.
//
// Stripe Checkout links expire after 24 hours, so one pasted into a welcome
// message days before arrival is dead by the time the guest opens it. This
// link points at host24 instead (/pay/city-tax/<token>); every visit creates
// or reuses a live Checkout page for the current amount, and a stay that is
// already paid just shows a thank-you. The token is the reservation id plus
// an HMAC of it, so a guest cannot reach another stay's page by guessing -
// no database column needed.

function secret(): string {
  const s = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET;
  if (!s) throw new Error("AUTH_SECRET / NEXTAUTH_SECRET is not set");
  return s;
}

function sign(reservationId: string): string {
  return crypto.createHmac("sha256", `city-tax-link:${secret()}`).update(reservationId).digest("base64url").slice(0, 16);
}

export function cityTaxLinkToken(reservationId: string): string {
  return `${reservationId}.${sign(reservationId)}`;
}

// Returns the reservation id for a valid token, or null.
export function reservationIdFromCityTaxToken(token: string): string | null {
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const id = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = sign(id);
  if (sig.length !== expected.length) return null;
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected)) ? id : null;
}

export function cityTaxPaymentUrl(reservationId: string, appUrl: string): string {
  return `${appUrl.replace(/\/$/, "")}/pay/city-tax/${cityTaxLinkToken(reservationId)}`;
}

export function formatMoney(cents: number, currency: string): string {
  return new Intl.NumberFormat("en-GB", { style: "currency", currency }).format(cents / 100);
}

export const CITY_TAX_FIELDS = ["[City Tax Payment Link]", "[City Tax Amount]", "[City Tax Reminder]"] as const;

// Values for the three city tax merge fields of one stay. Everything is blank
// when the property has no city tax rate or Stripe isn't connected, so a
// template that uses them never sends a broken link. [City Tax Reminder] is
// blank once the stay is paid - the pre-checkout message then simply says
// nothing about city tax.
export async function cityTaxMergeValues(reservationId: string, appUrl: string | undefined): Promise<Record<string, string>> {
  const blank = Object.fromEntries(CITY_TAX_FIELDS.map((f) => [f, ""]));
  if (!appUrl || !stripeConfigured()) return blank;

  const r = await prisma.reservation.findUnique({
    where: { id: reservationId },
    include: { property: true, cityTaxCharges: { where: { status: "PAID" }, select: { id: true }, take: 1 } },
  });
  if (!r || r.status === "CANCELLED") return blank;
  const quote = quoteCityTax(r.property, r);
  if (!quote || quote.amountCents <= 0) return blank;

  const link = cityTaxPaymentUrl(r.id, appUrl);
  const amount = `${formatMoney(quote.amountCents, quote.currency)} (${quote.description})`;
  const paid = r.cityTaxCharges.length > 0;
  return {
    "[City Tax Payment Link]": link,
    "[City Tax Amount]": amount,
    "[City Tax Reminder]": paid
      ? ""
      : `💳 If you haven't paid the ${r.property.cityTaxTitle.toLowerCase()} yet (${amount}), you can pay it securely by card here: ${link}`,
  };
}

// Fills the city tax fields into `values` only when the template uses one.
export async function addCityTaxMergeValues(
  templateBody: string,
  values: Record<string, string>,
  reservationId: string,
  appUrl: string | undefined
): Promise<void> {
  if (!CITY_TAX_FIELDS.some((f) => templateBody.includes(f))) return;
  Object.assign(values, await cityTaxMergeValues(reservationId, appUrl));
}

// The guest paid outside Stripe (cash, bank transfer). Records a PAID charge
// with no Stripe ids - which also stops the guest link, the reminder field
// and auto-charge - and cancels any open Stripe link so the guest can't pay
// a second time by accident.
export async function markCityTaxPaidManually(reservationId: string, amountCentsOverride?: number) {
  const r = await prisma.reservation.findUniqueOrThrow({
    where: { id: reservationId },
    include: { property: true, cityTaxCharges: { where: { status: "PAID" }, take: 1 } },
  });
  if (r.cityTaxCharges.length > 0) throw new Error("City tax is already marked as paid for this stay.");
  const quote = quoteCityTax(r.property, r);
  const amountCents = amountCentsOverride ?? quote?.amountCents;
  if (!amountCents || amountCents <= 0) throw new Error("No city tax amount to record - set a rate or enter the amount.");
  const nights = quote?.nights ?? Math.max(1, Math.round((r.checkOut.getTime() - r.checkIn.getTime()) / 86400000));

  const pending = await prisma.cityTaxCharge.findMany({ where: { reservationId, status: "PENDING" } });
  for (const p of pending) {
    if (p.stripeSessionId && stripeConfigured()) {
      try {
        await expireCheckoutSession(p.stripeSessionId, p.stripeAccountId);
      } catch (err) {
        console.error(`[city-tax] could not expire Stripe session ${p.stripeSessionId}:`, err);
      }
    }
  }
  await prisma.cityTaxCharge.updateMany({ where: { reservationId, status: "PENDING" }, data: { status: "CANCELED" } });

  return prisma.cityTaxCharge.create({
    data: {
      reservationId,
      amountCents,
      currency: r.property.currency,
      guests: quote?.guests ?? r.adults,
      nights,
      perNightCents: Math.round(amountCents / nights),
      status: "PAID",
      paidAt: new Date(),
    },
  });
}

// Reverses a PAID city tax record (a test payment, or "Mark paid" tapped by
// mistake). The rows are kept for history as CANCELED, so the stay is owed
// again: the guest link, the reminder field and the unpaid list all come
// back. Money taken by card is NOT refunded here - that is done in Stripe.
export async function undoCityTaxPaid(reservationId: string): Promise<{ undone: number; hadCardPayment: boolean }> {
  const paid = await prisma.cityTaxCharge.findMany({ where: { reservationId, status: "PAID" } });
  if (paid.length === 0) throw new Error("This stay has no city tax payment to undo.");
  await prisma.cityTaxCharge.updateMany({ where: { reservationId, status: "PAID" }, data: { status: "CANCELED" } });
  console.log(`[city-tax] reservation ${reservationId}: ${paid.length} PAID record(s) undone by the host`);
  return { undone: paid.length, hadCardPayment: paid.some((c) => !!c.stripePaymentIntentId || !!c.stripeSessionId) };
}
