import Stripe from "stripe";
import { prisma } from "@/lib/prisma";
import { connectedAccountFor, requestOptions } from "@/lib/stripe-connect-route";

// Bratislava-style local city tax (e.g. 3.5 EUR/guest/night), collected by
// card via a Stripe Checkout link instead of the current manual bank
// transfer nobody can verify without asking the guest directly.
//
// Deliberately NOT routed through Channex's Payment Application API. That
// API only charges against a Channex booking_id (POST /bookings/:id/...,
// confirmed against the real docs) - Bratislava's two properties are
// Smoobu-managed, and a Smoobu-sourced reservation has no Channex booking to
// charge against and never will (Smoobu and Channex are deliberately
// separate booking silos throughout this codebase - see channex-bookings.ts,
// ari-outbox.ts). So this is plain Stripe, works identically for every
// property regardless of which channel manager owns it, and cannot touch
// Smoobu's booking flow at all since it never talks to Smoobu or Channex.
export function stripeConfigured(): boolean {
  return !!process.env.STRIPE_SECRET_KEY;
}

let client: Stripe | null = null;
function stripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("STRIPE_SECRET_KEY is not set");
  if (!client) client = new Stripe(key);
  return client;
}

// Shared client for the Stripe Connect helpers (lib/stripe-connect.ts).
export function stripeApi(): Stripe {
  return stripe();
}

export interface CityTaxQuote {
  nights: number;
  guests: number;
  // Kept for CityTaxCharge's existing perNightCents column (a record-keeping
  // field, not itself the calculation) - derived from the total under every
  // logic, not just per_person_per_night. Charge amountCents / description
  // are the actual result of the logic chosen.
  perNightCents: number;
  amountCents: number;
  currency: string;
  description: string;
}

function nightsBetween(checkIn: Date, checkOut: Date): number {
  return Math.max(1, Math.round((checkOut.getTime() - checkIn.getTime()) / 86400000));
}

// Mirrors Channex's Logic enum exactly (percent | per_booking | per_room |
// per_night | per_person | per_room_per_night | per_person_per_night) - the
// same rule now drives both what StayHQ actually charges via Stripe and
// what Channex discloses to the OTA, so the two can never describe two
// different taxes. "per_room"/"per_room_per_night" treat every StayHQ
// property as the one bookable unit it is (no per-room split like a
// multi-room hotel), so they equal "per_booking"/"per_night".
function computeCityTaxAmount(
  logic: string,
  rate: number,
  nights: number,
  guests: number,
  totalAmount: number | null | undefined
): { amount: number; description: string } {
  switch (logic) {
    case "percent":
      return { amount: ((totalAmount ?? 0) * rate) / 100, description: `${rate}% of the booking total` };
    case "per_booking":
    case "per_room":
      return { amount: rate, description: "flat, per booking" };
    case "per_night":
    case "per_room_per_night":
      return { amount: rate * nights, description: `${nights} night(s) × ${rate}/night` };
    case "per_person":
      return { amount: rate * guests, description: `${guests} guest(s) × ${rate}/guest` };
    case "per_person_per_night":
    default:
      return { amount: rate * nights * guests, description: `${nights} night(s) × ${guests} guest(s) × ${rate}/guest/night` };
  }
}

// Adults only by default - many municipalities (Bratislava included, in
// practice) exempt children below some age, and that threshold varies and
// isn't something to hardcode as fact here. The quote is a starting point,
// not a legal calculation - the host can adjust guest count or the total
// before sending, so this never silently over- or under-charges based on an
// assumption this code can't verify.
export function quoteCityTax(
  property: { cityTaxPerNight: number | null; currency: string; cityTaxLogic?: string | null },
  reservation: { checkIn: Date; checkOut: Date; adults: number; totalAmount?: number | null; cityTaxAmount?: number | null }
): CityTaxQuote | null {
  const nights = nightsBetween(reservation.checkIn, reservation.checkOut);
  const guests = reservation.adults;
  // The channel's own figure is the source of truth (Booking.com's "mestská
  // daň" via Smoobu): it is exactly what the guest was shown, for the guests
  // and rate the channel used, and needs no property setting at all. The
  // property rate below is only an optional fallback for bookings that don't
  // carry one (direct bookings, other channels) - unset means no city tax for
  // those.
  if (reservation.cityTaxAmount != null && reservation.cityTaxAmount > 0) {
    const amountCents = Math.round(reservation.cityTaxAmount * 100);
    return {
      nights,
      guests,
      perNightCents: Math.round(amountCents / nights),
      amountCents,
      currency: property.currency,
      description: `as calculated by the booking channel for ${nights} night(s), ${guests} guest(s)`,
    };
  }
  if (!property.cityTaxPerNight) return null;
  const { amount, description } = computeCityTaxAmount(
    property.cityTaxLogic || "per_person_per_night",
    property.cityTaxPerNight,
    nights,
    guests,
    reservation.totalAmount
  );
  const amountCents = Math.round(amount * 100);
  return {
    nights,
    guests,
    perNightCents: Math.round(amountCents / nights),
    amountCents,
    currency: property.currency,
    description,
  };
}

// Reuses an existing unpaid Checkout Session rather than minting a new one
// every time the host clicks "send link" - Stripe Checkout Sessions expire
// after 24h on their own, so an old PENDING row past that is simply
// abandoned and a fresh one is created.
const SESSION_REUSE_WINDOW_MS = 23 * 60 * 60 * 1000;

export async function createOrReuseCityTaxCharge(
  reservationId: string,
  amountCentsOverride: number | undefined,
  appUrl: string,
  // Where Stripe sends the payer afterwards. Defaults to the host's
  // reservation page; the guest-facing /pay link passes its own public page,
  // since a guest landing on the host24 login screen looks broken.
  returnUrls?: { success: string; cancel: string }
): Promise<{ url: string; charge: { id: string; amountCents: number; currency: string; status: string } }> {
  const reservation = await prisma.reservation.findUniqueOrThrow({
    where: { id: reservationId },
    include: { property: true, guest: true },
  });

  const pending = await prisma.cityTaxCharge.findFirst({
    where: { reservationId, status: "PENDING", createdAt: { gt: new Date(Date.now() - SESSION_REUSE_WINDOW_MS) } },
    orderBy: { createdAt: "desc" },
  });
  // The owner's connected Stripe account when the property has one ready;
  // otherwise the platform account, as before.
  const account = connectedAccountFor(reservation.property);
  const successUrl = returnUrls?.success ?? `${appUrl}/reservations/${reservationId}?cityTax=paid`;
  const cancelUrl = returnUrls?.cancel ?? `${appUrl}/reservations/${reservationId}?cityTax=cancelled`;

  if (pending?.stripeSessionId && (pending.stripeAccountId ?? null) === account) {
    const session = await stripe().checkout.sessions.retrieve(pending.stripeSessionId, undefined, requestOptions(account));
    // Reused only when it returns the payer to the same place - a session the
    // host created must not send a guest to the host's login page.
    if (session.status === "open" && session.url && session.success_url === successUrl) {
      return { url: session.url, charge: { id: pending.id, amountCents: pending.amountCents, currency: pending.currency, status: pending.status } };
    }
  }

  const quote = quoteCityTax(reservation.property, reservation);
  if (!quote && amountCentsOverride === undefined) {
    throw new Error(`${reservation.property.name} has no city tax rate set, and no amount was provided`);
  }
  const amountCents = amountCentsOverride ?? quote!.amountCents;
  if (amountCents <= 0) throw new Error("Amount must be greater than zero");

  const session = await stripe().checkout.sessions.create({
    mode: "payment",
    line_items: [
      {
        price_data: {
          currency: reservation.property.currency.toLowerCase(),
          unit_amount: amountCents,
          product_data: {
            name: `${reservation.property.cityTaxTitle} — ${reservation.property.name}`,
            description: quote?.description,
          },
        },
        quantity: 1,
      },
    ],
    customer_email: reservation.guest.email || undefined,
    success_url: successUrl,
    cancel_url: cancelUrl,
    metadata: { reservationId, propertyId: reservation.propertyId },
  }, requestOptions(account));

  if (!session.url) throw new Error("Stripe did not return a Checkout URL");

  const charge = await prisma.cityTaxCharge.create({
    data: {
      reservationId,
      amountCents,
      currency: reservation.property.currency,
      guests: quote?.guests ?? reservation.adults,
      nights: quote?.nights ?? nightsBetween(reservation.checkIn, reservation.checkOut),
      perNightCents: quote?.perNightCents ?? Math.round(amountCents / Math.max(1, nightsBetween(reservation.checkIn, reservation.checkOut))),
      stripeSessionId: session.id,
      stripeAccountId: account,
      status: "PENDING",
    },
  });

  return { url: session.url, charge: { id: charge.id, amountCents: charge.amountCents, currency: charge.currency, status: charge.status } };
}

// Closes an open Checkout page so it can no longer take a payment.
export async function expireCheckoutSession(sessionId: string, accountId?: string | null): Promise<void> {
  const opts = requestOptions(accountId);
  const session = await stripe().checkout.sessions.retrieve(sessionId, undefined, opts);
  if (session.status === "open") await stripe().checkout.sessions.expire(sessionId, undefined, opts);
}

export async function markCityTaxPaid(stripeSessionId: string, paymentIntentId: string | null): Promise<void> {
  // CANCELED too: a guest can finish paying on a page that was closed a
  // moment earlier (e.g. the host just marked the stay paid by transfer).
  // The money was taken, so it must show as PAID - two PAID rows then tell
  // the host to refund one.
  await prisma.cityTaxCharge.updateMany({
    where: { stripeSessionId, status: { in: ["PENDING", "CANCELED"] } },
    data: { status: "PAID", paidAt: new Date(), stripePaymentIntentId: paymentIntentId },
  });
}

// ---------------------------------------------------------------------------
// Save a card now, charge it later - the "eventual future charge" pattern
// from Channex's Payment Application API docs (pre_auth_payment then
// settle_payment), rebuilt directly on Stripe since every endpoint in that
// API is scoped to a Channex booking_id, which a Smoobu-sourced reservation
// (Bratislava, today) will never have. Once Bratislava's properties migrate
// to Channex, they can use the native flow too - this one keeps working
// exactly the same for any property regardless of channel manager.
//
// Two Stripe calls apart from the Checkout Session itself: retrieving the
// completed session with setup_intent.payment_method expanded (the webhook
// payload alone doesn't carry the resulting card's brand/last4), and later
// a server-side PaymentIntent confirmed off_session against that saved
// payment method.
// ---------------------------------------------------------------------------

const CARD_SETUP_REUSE_WINDOW_MS = 23 * 60 * 60 * 1000; // mirrors SESSION_REUSE_WINDOW_MS above

export interface GuestCardOnFileInfo {
  status: string;
  cardBrand: string | null;
  cardLast4: string | null;
}

export async function getGuestCardOnFile(reservationId: string): Promise<GuestCardOnFileInfo | null> {
  const card = await prisma.guestCardOnFile.findUnique({
    where: { reservationId },
    select: { status: true, cardBrand: true, cardLast4: true },
  });
  return card;
}

// Creates (or reuses an open) Checkout Session in "setup" mode: the guest
// enters their card once, nothing is charged, and Stripe hands back a
// reusable PaymentMethod attached to a Customer. Deliberately does NOT
// reuse or touch an existing SAVED card - only a still-open PENDING link -
// so a stray resend can never silently invalidate a card that already
// works.
export async function createOrReuseCardSetupLink(reservationId: string, appUrl: string): Promise<{ url: string }> {
  const reservation = await prisma.reservation.findUniqueOrThrow({
    where: { id: reservationId },
    include: { guest: true, property: true },
  });

  const existing = await prisma.guestCardOnFile.findUnique({ where: { reservationId } });
  // The comment above promises a SAVED card is never touched - this is what
  // actually enforces that. Without it, falling through to create a new
  // session would upsert over the SAVED row below and wipe a card that
  // already works, which is exactly the failure mode auto-charge makes
  // dangerous instead of just awkward.
  if (existing?.status === "SAVED") {
    throw new Error("A card is already saved for this reservation - nothing to send.");
  }
  if (
    existing?.status === "PENDING" &&
    existing.stripeSessionId &&
    existing.updatedAt.getTime() > Date.now() - CARD_SETUP_REUSE_WINDOW_MS
  ) {
    const session = await stripe().checkout.sessions.retrieve(existing.stripeSessionId);
    if (session.status === "open" && session.url) return { url: session.url };
  }

  const session = await stripe().checkout.sessions.create({
    mode: "setup",
    // "setup" mode has no line items to infer eligible payment methods
    // from, so Stripe requires currency explicitly - confirmed live, this
    // call 400'd with "Missing required param: currency" without it.
    currency: reservation.property.currency.toLowerCase(),
    // Without this, a "setup" mode session does not necessarily create a
    // Customer object - confirmed live: the resulting PaymentMethod saved
    // fine, but session.customer came back null, and an off-session charge
    // requires BOTH customer and payment_method. "always" is required here,
    // not optional, for chargeSavedCard() to ever be able to charge this.
    customer_creation: "always",
    customer_email: reservation.guest.email || undefined,
    success_url: `${appUrl}/reservations/${reservationId}?cardSaved=1`,
    cancel_url: `${appUrl}/reservations/${reservationId}?cardSaved=cancelled`,
    metadata: { reservationId },
  });
  if (!session.url) throw new Error("Stripe did not return a Checkout URL");

  await prisma.guestCardOnFile.upsert({
    where: { reservationId },
    create: { reservationId, status: "PENDING", stripeSessionId: session.id },
    update: {
      status: "PENDING",
      stripeSessionId: session.id,
      stripeCustomerId: null,
      stripePaymentMethodId: null,
      cardBrand: null,
      cardLast4: null,
    },
  });

  return { url: session.url };
}

// Stripe webhook counterpart to markCityTaxPaid, for a "setup" mode session.
export async function markCardSaved(stripeSessionId: string): Promise<void> {
  const session = await stripe().checkout.sessions.retrieve(stripeSessionId, {
    expand: ["setup_intent.payment_method"],
  });
  const setupIntent = session.setup_intent;
  if (!setupIntent || typeof setupIntent === "string") {
    throw new Error(`Checkout session ${stripeSessionId} has no expanded setup_intent`);
  }
  const pm = setupIntent.payment_method && typeof setupIntent.payment_method !== "string" ? setupIntent.payment_method : null;
  const customerId = typeof session.customer === "string" ? session.customer : session.customer?.id ?? null;

  await prisma.guestCardOnFile.updateMany({
    where: { stripeSessionId },
    data: {
      status: "SAVED",
      stripeCustomerId: customerId,
      stripePaymentMethodId: pm?.id ?? null,
      cardBrand: pm?.card?.brand ?? null,
      cardLast4: pm?.card?.last4 ?? null,
    },
  });
}

export interface SavedCardChargeResult {
  charge: { id: string; amountCents: number; currency: string; status: string };
}

// Charges the card saved above, with the guest not present. A card that
// requires interactive authentication (3D Secure) for this specific amount
// cannot complete off-session - Stripe returns "authentication_required",
// surfaced here as a clear instruction rather than a bare Stripe error, so
// the host knows to fall back to sendCityTaxLink instead of wondering why a
// "saved" card just failed to charge.
export async function chargeSavedCard(
  reservationId: string,
  amountCents: number,
  description?: string
): Promise<SavedCardChargeResult> {
  if (amountCents <= 0) throw new Error("Amount must be greater than zero");

  const card = await prisma.guestCardOnFile.findUnique({ where: { reservationId } });
  if (!card || card.status !== "SAVED" || !card.stripeCustomerId || !card.stripePaymentMethodId) {
    throw new Error("No saved card on file for this reservation yet");
  }

  const reservation = await prisma.reservation.findUniqueOrThrow({
    where: { id: reservationId },
    include: { property: true },
  });
  const nights = nightsBetween(reservation.checkIn, reservation.checkOut);

  let paymentIntent: Stripe.PaymentIntent;
  try {
    paymentIntent = await stripe().paymentIntents.create({
      amount: amountCents,
      currency: reservation.property.currency.toLowerCase(),
      customer: card.stripeCustomerId,
      payment_method: card.stripePaymentMethodId,
      off_session: true,
      confirm: true,
      description: description || `${reservation.property.cityTaxTitle} — ${reservation.property.name}`,
      metadata: { reservationId, propertyId: reservation.propertyId },
    });
  } catch (err) {
    const stripeErr = err as { code?: string; message?: string };
    if (stripeErr.code === "authentication_required") {
      throw new Error("The saved card needs the guest to re-authenticate for this charge - send a new payment link instead.");
    }
    throw err instanceof Error ? err : new Error(stripeErr.message || "Charge failed");
  }

  const charge = await prisma.cityTaxCharge.create({
    data: {
      reservationId,
      amountCents,
      currency: reservation.property.currency,
      guests: reservation.adults,
      nights,
      perNightCents: Math.round(amountCents / Math.max(1, nights)),
      stripePaymentIntentId: paymentIntent.id,
      status: paymentIntent.status === "succeeded" ? "PAID" : "PENDING",
      paidAt: paymentIntent.status === "succeeded" ? new Date() : null,
    },
  });

  return { charge: { id: charge.id, amountCents: charge.amountCents, currency: charge.currency, status: charge.status } };
}

// Resolves the [City Tax Card Link] merge field for a template send - real
// link when the host has turned auto-charge on for this property and set a
// rate, empty otherwise. A host can still write that token into a template
// before flipping the toggle on; this is what makes it render as nothing
// rather than a broken link until they do. Errors (e.g. a card already
// saved, Stripe hiccup) are swallowed to "" rather than thrown, so one bad
// link can never take down an entire template send.
export async function resolveCityTaxCardLinkForTemplate(
  reservationId: string,
  property: { cityTaxAutoChargeEnabled: boolean; cityTaxPerNight: number | null; stripeAccountId?: string | null },
  appUrl: string
): Promise<string> {
  if (!property.cityTaxAutoChargeEnabled || property.cityTaxPerNight == null) return "";
  // Saved cards live on the platform account, so charging one would pay the
  // city tax to the platform instead of the owner. Owners' properties use
  // the payment link only.
  if (property.stripeAccountId) return "";
  try {
    const { url } = await createOrReuseCardSetupLink(reservationId, appUrl);
    return url;
  } catch (err) {
    console.error(`[city-tax] couldn't resolve the auto-send card link for reservation ${reservationId}:`, err);
    return "";
  }
}

// Two Stripe endpoints can point at the same URL: the platform's own events
// (STRIPE_WEBHOOK_SECRET) and events from owners' connected accounts
// (STRIPE_CONNECT_WEBHOOK_SECRET). Each signs with its own secret, so the
// event is accepted if either verifies.
export function verifyStripeWebhookSignature(rawBody: string, signature: string): Stripe.Event {
  const secrets = [process.env.STRIPE_WEBHOOK_SECRET, process.env.STRIPE_CONNECT_WEBHOOK_SECRET].filter(Boolean) as string[];
  if (secrets.length === 0) throw new Error("STRIPE_WEBHOOK_SECRET is not set");
  let lastError: unknown;
  for (const secret of secrets) {
    try {
      return stripe().webhooks.constructEvent(rawBody, signature, secret);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}
