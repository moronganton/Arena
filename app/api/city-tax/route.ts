import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { createOrReuseCityTaxCharge, quoteCityTax, stripeConfigured, getGuestCardOnFile } from "@/lib/city-tax";
import { resolveAppOrigin } from "@/lib/app-url";
import { cityTaxPaymentUrl, markCityTaxPaidManually, undoCityTaxPaid } from "@/lib/city-tax-link";
import { buildCityTaxOverview, sendCityTaxReminder, setCityTaxTrackFrom } from "@/lib/city-tax-overview";

//   GET  /api/city-tax?reservationId=...   -> quote + charge history for one stay
//   GET  /api/city-tax                     -> account-wide "who paid" report
//   POST /api/city-tax  { reservationId, amountCents? }  -> creates/reuses a payment link
//   POST /api/city-tax  { reservationId, action: "markPaid", amountCents? } -> paid outside Stripe (cash/transfer)
//   POST /api/city-tax  { reservationId, action: "undoPaid" } -> owed again (test payment / mistaken mark)
//   POST /api/city-tax  { reservationId, action: "sendReminder" } -> message the guest the amount + link
//   POST /api/city-tax  { action: "setTrackFrom", date: "YYYY-MM-DD" | null } -> count stays from this date
export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const reservationId = new URL(req.url).searchParams.get("reservationId");

  if (reservationId) {
    const reservation = await prisma.reservation.findFirst({
      where: { id: reservationId, property: { ownerId: session.user.id } },
      include: { property: true, cityTaxCharges: { orderBy: { createdAt: "desc" } } },
    });
    if (!reservation) return NextResponse.json({ error: "Reservation not found" }, { status: 404 });
    return NextResponse.json({
      // Due when the booking carries the channel's city tax, or the property
      // has a fallback rate.
      configured: !!quoteCityTax(reservation.property, reservation),
      quote: quoteCityTax(reservation.property, reservation),
      charges: reservation.cityTaxCharges,
      card: await getGuestCardOnFile(reservationId),
      // The permanent guest link ([City Tax Payment Link]) - what to paste
      // into a message by hand.
      paymentUrl: stripeConfigured() ? cityTaxPaymentUrl(reservationId, resolveAppOrigin(req)) : null,
    });
  }

  // Account-wide report: every charge across every property this user owns,
  // newest first - the "always see who paid or not" view.
  const charges = await prisma.cityTaxCharge.findMany({
    where: { reservation: { property: { ownerId: session.user.id } } },
    include: { reservation: { include: { guest: true, property: { select: { name: true } } } } },
    orderBy: { createdAt: "desc" },
    take: 200,
  });

  // Follow-up view: who owes, how urgently, and whether they were reminded.
  const overview = await buildCityTaxOverview(session.user.id, resolveAppOrigin(req));
  return NextResponse.json({ charges, overview });
}

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await req.json().catch(() => ({}));
  const { reservationId, amountCents, action, date } = body as { reservationId?: string; amountCents?: number; action?: string; date?: string | null };

  if (action === "setTrackFrom") {
    try {
      await setCityTaxTrackFrom(session.user.id, date || null);
      return NextResponse.json({ ok: true });
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : "Could not save the date" }, { status: 400 });
    }
  }

  if (!reservationId) return NextResponse.json({ error: "reservationId is required" }, { status: 400 });

  const reservation = await prisma.reservation.findFirst({
    where: { id: reservationId, property: { ownerId: session.user.id } },
    select: { id: true },
  });
  if (!reservation) return NextResponse.json({ error: "Reservation not found" }, { status: 404 });

  if (action === "sendReminder") {
    try {
      return NextResponse.json(await sendCityTaxReminder(reservationId, resolveAppOrigin(req)));
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : "Could not send the reminder" }, { status: 400 });
    }
  }

  if (action === "undoPaid") {
    try {
      return NextResponse.json(await undoCityTaxPaid(reservationId));
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : "Could not undo" }, { status: 400 });
    }
  }

  if (action === "markPaid") {
    try {
      return NextResponse.json({ charge: await markCityTaxPaidManually(reservationId, amountCents) });
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : "Could not mark as paid" }, { status: 400 });
    }
  }

  if (!stripeConfigured()) {
    return NextResponse.json({ error: "STRIPE_SECRET_KEY is not set in Railway yet" }, { status: 400 });
  }

  try {
    const result = await createOrReuseCityTaxCharge(reservationId, amountCents, resolveAppOrigin(req));
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to create payment link" }, { status: 400 });
  }
}
