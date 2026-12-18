import { NextRequest, NextResponse } from "next/server";
import { requireDebugAccess } from "@/lib/debug-auth";
import { prisma } from "@/lib/prisma";
import { smoobuFetch } from "@/lib/channels/smoobu-core";

// Read-only. Shows where (if anywhere) Smoobu carries the city tax of recent
// Booking.com stays, so host24 can take the exact amount from the booking
// instead of a fixed rate. For each stay: the Smoobu booking's non-personal
// fields (and the names of all fields, to discover new ones), its full
// price breakdown (GET /reservations/:id/price-elements), and only the lines
// of the booking note that mention a tax or fee. GET requests only - nothing
// is written to Smoobu.
//
//   GET /api/debug/smoobu-city-tax            -> last 20 Smoobu stays
//   GET /api/debug/smoobu-city-tax?limit=40
const PERSONAL = new Set(["guest-name", "firstname", "lastname", "email", "phone", "address", "notice", "guest-app-url", "assistant-notice"]);
const TAX_LINE = /tax|city|tourist|kurtaxe|da[nň]|poplatok|ubytovan|levy|fee|charge/i;

export async function GET(req: NextRequest) {
  const access = await requireDebugAccess(req);
  if (!access.ok) return access.response;
  const userId = access.userId;
  const limit = Math.min(Math.max(Number(new URL(req.url).searchParams.get("limit")) || 20, 1), 60);

  const account = await prisma.smoobuAccount.findUnique({ where: { userId } });
  if (!account) return NextResponse.json({ error: "Smoobu not connected" }, { status: 404 });

  const reservations = await prisma.reservation.findMany({
    where: { property: { ownerId: userId }, externalId: { startsWith: "smoobu-" }, status: { not: "CANCELLED" } },
    include: { property: { select: { name: true, cityTaxPerNight: true } } },
    orderBy: { checkIn: "desc" },
    take: limit,
  });

  const out = [];
  for (const r of reservations) {
    const smoobuId = r.externalId!.replace("smoobu-", "");
    const nights = Math.max(1, Math.round((r.checkOut.getTime() - r.checkIn.getTime()) / 86400000));
    const row: Record<string, unknown> = {
      property: r.property.name,
      reservationRef: r.id.slice(-8),
      smoobuId,
      checkIn: r.checkIn.toISOString().slice(0, 10),
      nights,
      adults: r.adults,
      children: r.children,
      expectedAt3: 3 * nights * r.adults,
      expectedAt3_5: 3.5 * nights * r.adults,
    };
    try {
      const b = (await smoobuFetch(account.apiKey, `/reservations/${smoobuId}`)) as Record<string, unknown>;
      row.bookingFieldNames = Object.keys(b);
      row.booking = Object.fromEntries(Object.entries(b).filter(([k]) => !PERSONAL.has(k)));
      const notice = typeof b.notice === "string" ? b.notice : "";
      row.noticeTaxLines = notice
        .split(/\r?\n|(?<=\.)\s+/)
        .map((l) => l.trim())
        .filter((l) => l && TAX_LINE.test(l))
        .slice(0, 12);
    } catch (err) {
      row.bookingError = err instanceof Error ? err.message : String(err);
    }
    try {
      row.priceElements = await smoobuFetch(account.apiKey, `/reservations/${smoobuId}/price-elements`);
    } catch (err) {
      row.priceElementsError = err instanceof Error ? err.message : String(err);
    }
    out.push(row);
  }
  return NextResponse.json({ checked: out.length, items: out });
}
