import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { stripeConfigured } from "@/lib/city-tax";
import { resolveAppOrigin } from "@/lib/app-url";
import {
  payoutAccountStatus,
  startPayoutOnboarding,
  refreshPayoutAccount,
  disconnectPayoutAccount,
  type ConnectType,
} from "@/lib/stripe-connect";

// The owner's payout account for this property's city tax (Stripe Connect).
//
//   GET  /api/properties/:id/payout-account
//   POST /api/properties/:id/payout-account { action: "start", type: "standard"|"express", country: "SK" } -> { url }
//   POST /api/properties/:id/payout-account { action: "refresh" }
//   POST /api/properties/:id/payout-account { action: "disconnect" }
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  try {
    return NextResponse.json({ stripeConfigured: stripeConfigured(), ...(await payoutAccountStatus(id, session.user.id)) });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Not found" }, { status: 404 });
  }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;
  const body = (await req.json().catch(() => ({}))) as { action?: string; type?: string; country?: string };

  try {
    if (body.action === "disconnect") {
      await disconnectPayoutAccount(id, session.user.id);
      return NextResponse.json(await payoutAccountStatus(id, session.user.id));
    }
    if (!stripeConfigured()) return NextResponse.json({ error: "Stripe isn't set up yet (STRIPE_SECRET_KEY)." }, { status: 400 });
    if (body.action === "start") {
      const { url } = await startPayoutOnboarding(id, session.user.id, body.type as ConnectType, (body.country || "").toUpperCase(), resolveAppOrigin(req));
      return NextResponse.json({ url });
    }
    if (body.action === "refresh") {
      const status = await payoutAccountStatus(id, session.user.id);
      if (status.accountId) await refreshPayoutAccount(status.accountId);
      return NextResponse.json(await payoutAccountStatus(id, session.user.id));
    }
    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Something went wrong";
    console.error(`[payout-account] property ${id}:`, err);
    return NextResponse.json({ error: msg }, { status: msg === "Property not found" ? 404 : 400 });
  }
}
