import { NextRequest, NextResponse } from "next/server";
import { requireDebugAccess } from "@/lib/debug-auth";
import { prisma } from "@/lib/prisma";
import { smoobuFetch } from "@/lib/channels/smoobu-core";
import { cityTaxFromPriceDetails } from "@/lib/booking-city-tax";

// Read-only history report: every stay Smoobu holds for the host's mapped
// apartments, from a start date until today, with the city tax each booking
// carried (Booking.com's own figure from the price details). Totals per
// apartment and per month, plus how many stays had no city tax line, by
// channel. GET requests to Smoobu only - nothing is written anywhere.
//
//   GET /api/debug/city-tax-history                  -> from 2024-01-01
//   GET /api/debug/city-tax-history?from=2025-06-01
type B = {
  id: number;
  type?: string;
  arrival: string;
  departure: string;
  apartment?: { id: number; name: string };
  channel?: { name: string };
  adults?: number;
  children?: number;
  price?: number;
  "price-details"?: string | null;
  "is-blocked-booking"?: boolean;
};

export async function GET(req: NextRequest) {
  const access = await requireDebugAccess(req);
  if (!access.ok) return access.response;
  const userId = access.userId;

  const from = new URL(req.url).searchParams.get("from") || "2024-01-01";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return NextResponse.json({ error: "from must be YYYY-MM-DD" }, { status: 400 });
  const today = new Date().toISOString().slice(0, 10);

  const account = await prisma.smoobuAccount.findUnique({ where: { userId } });
  if (!account) return NextResponse.json({ error: "Smoobu not connected" }, { status: 404 });
  const mappings = await prisma.channelConfig.findMany({
    where: { channel: "SMOOBU", property: { ownerId: userId } },
    include: { property: { select: { name: true } } },
  });
  const nameByApartment = new Map(mappings.map((m) => [String(m.listingId), m.property.name]));

  const stays: B[] = [];
  let page = 1;
  let pages = 1;
  while (page <= Math.min(pages, 50)) {
    const data = await smoobuFetch(
      account.apiKey,
      // from/to are the range parameters host24's sync already relies on
      // (arrivalFrom/arrivalTo were ignored - Smoobu then returned only stays
      // overlapping today). Arrivals are filtered to the window below.
      `/reservations?from=${from}&to=${today}&page=${page}&pageSize=100&excludeBlocked=true`
    );
    pages = data.page_count || 1;
    for (const b of (data.bookings || []) as B[]) {
      if (b["is-blocked-booking"]) continue;
      if ((b.type || "").toLowerCase().includes("cancel")) continue;
      if (!nameByApartment.has(String(b.apartment?.id))) continue;
      if (b.arrival < from || b.arrival > today) continue;
      stays.push(b);
    }
    page++;
  }

  const nightsOf = (b: B) => Math.max(1, Math.round((Date.parse(b.departure) - Date.parse(b.arrival)) / 86400000));
  type Agg = { stays: number; nights: number; guestNights: number; cityTax: number; withCityTax: number; withoutByChannel: Record<string, number>; revenue: number };
  const blank = (): Agg => ({ stays: 0, nights: 0, guestNights: 0, cityTax: 0, withCityTax: 0, withoutByChannel: {}, revenue: 0 });
  const byProperty = new Map<string, Agg>();
  const byMonth = new Map<string, Map<string, Agg>>();
  const total = blank();
  let first = "", last = "";

  for (const b of stays) {
    const prop = nameByApartment.get(String(b.apartment?.id))!;
    const month = b.arrival.slice(0, 7);
    const tax = cityTaxFromPriceDetails(b["price-details"]);
    const channel = b.channel?.name || "Unknown";
    const n = nightsOf(b);
    for (const a of [
      total,
      byProperty.get(prop) ?? byProperty.set(prop, blank()).get(prop)!,
      (byMonth.get(month) ?? byMonth.set(month, new Map()).get(month)!).get(prop) ??
        byMonth.get(month)!.set(prop, blank()).get(prop)!,
    ]) {
      a.stays++;
      a.nights += n;
      a.guestNights += n * (b.adults ?? 1);
      a.revenue += b.price ?? 0;
      if (tax != null) {
        a.cityTax += tax;
        a.withCityTax++;
      } else a.withoutByChannel[channel] = (a.withoutByChannel[channel] ?? 0) + 1;
    }
    if (!first || b.arrival < first) first = b.arrival;
    if (!last || b.arrival > last) last = b.arrival;
  }

  const round = (a: Agg) => ({ ...a, cityTax: Math.round(a.cityTax * 100) / 100, revenue: Math.round(a.revenue * 100) / 100 });
  return NextResponse.json({
    window: { arrivalsFrom: from, arrivalsTo: today, firstArrivalFound: first || null, lastArrivalFound: last || null },
    note: "cityTax = sum of the city tax line each booking carried (Booking.com's own figure). Stays without that line are counted under withoutByChannel.",
    total: round(total),
    byProperty: Object.fromEntries([...byProperty].map(([k, v]) => [k, round(v)])),
    byMonth: Object.fromEntries(
      [...byMonth].sort(([a], [b]) => a.localeCompare(b)).map(([m, props]) => [m, Object.fromEntries([...props].map(([k, v]) => [k, round(v)]))])
    ),
  });
}
