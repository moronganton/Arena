import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { createOrReuseCityTaxCharge, quoteCityTax, stripeConfigured } from "@/lib/city-tax";
import { reservationIdFromCityTaxToken, formatMoney } from "@/lib/city-tax-link";
import { resolveAppOrigin } from "@/lib/app-url";

// Public, guest-facing city tax payment link (the [City Tax Payment Link]
// merge field). No login: the signed token is the authorisation, and it only
// ever leads to paying this one stay's city tax.
//
//   GET /pay/city-tax/<token>                 -> redirect to a live Stripe Checkout page
//   GET /pay/city-tax/<token>?status=paid     -> thank-you page (Stripe success return)
//   GET /pay/city-tax/<token>?status=cancelled-> "not paid yet" page with a retry button

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function page(title: string, body: string, status = 200): NextResponse {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>
:root{color-scheme:light dark}
body{margin:0;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:light-dark(#f4f6fa,#0f1218);color:light-dark(#141821,#e9edf3);display:grid;place-items:center;min-height:100vh;padding:16px;box-sizing:border-box}
main{max-width:440px;width:100%;background:light-dark(#fff,#181c24);border-radius:16px;padding:28px 24px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
h1{font-size:22px;line-height:1.25;margin:0 0 10px}p{margin:0 0 12px;color:light-dark(#4a5263,#aab3c2)}
.amt{font-size:30px;font-weight:700;color:inherit;margin:6px 0 2px}
a.btn{display:inline-block;margin-top:8px;background:#2f5bea;color:#fff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:10px}
</style></head><body><main>${body}</main></body></html>`;
  return new NextResponse(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const reservationId = reservationIdFromCityTaxToken(token);
  if (!reservationId) return page("Link not valid", `<h1>This link is not valid</h1><p>Please use the link from your host's message, or contact your host.</p>`, 404);

  const r = await prisma.reservation.findUnique({
    where: { id: reservationId },
    include: { property: true, cityTaxCharges: { where: { status: "PAID" }, take: 1 } },
  });
  if (!r) return page("Link not valid", `<h1>This link is not valid</h1><p>Please contact your host.</p>`, 404);

  const title = r.property.cityTaxTitle || "City tax";
  const place = esc(r.property.name);
  const status = req.nextUrl.searchParams.get("status");

  if (r.cityTaxCharges.length > 0 || status === "paid") {
    return page("Thank you", `<h1>Thank you - your ${esc(title.toLowerCase())} is paid</h1><p>${place}</p><p>A receipt has been sent to your e-mail by our payment provider. Nothing else to do - enjoy your stay!</p>`);
  }
  if (r.status === "CANCELLED") {
    return page("Nothing to pay", `<h1>Nothing to pay</h1><p>This booking at ${place} is cancelled, so no ${esc(title.toLowerCase())} is due.</p>`);
  }

  const quote = quoteCityTax(r.property, r);
  if (!quote || !stripeConfigured()) {
    return page("Payment not available", `<h1>Online payment isn't available right now</h1><p>Please contact your host about the ${esc(title.toLowerCase())} for ${place}.</p>`, 503);
  }

  const self = `${resolveAppOrigin(req)}/pay/city-tax/${encodeURIComponent(token)}`;
  if (status === "cancelled") {
    return page(title, `<h1>${esc(title)} not paid yet</h1><p>${place}</p><p class="amt">${esc(formatMoney(quote.amountCents, quote.currency))}</p><p>${esc(quote.description)}</p><a class="btn" href="${esc(self)}">Pay by card</a>`);
  }

  try {
    const { url } = await createOrReuseCityTaxCharge(r.id, undefined, resolveAppOrigin(req), {
      success: `${self}?status=paid`,
      cancel: `${self}?status=cancelled`,
    });
    return NextResponse.redirect(url, 303);
  } catch (err) {
    console.error(`[city-tax] guest payment link failed for reservation ${r.id}:`, err);
    return page("Payment not available", `<h1>Something went wrong</h1><p>We couldn't open the payment page. Please try again in a few minutes, or contact your host.</p>`, 502);
  }
}
