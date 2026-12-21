import { prisma } from "@/lib/prisma";
import { stripeApi } from "@/lib/city-tax";

// Stripe Connect for city tax: each property can have its owner's own Stripe
// account (and so their own bank account) receive its city tax. host24's
// Stripe account is the platform; payments are created directly on the
// owner's account ("direct charges"), so the money, the receipt and the
// payout belong to the owner.
//
// Both account types work through the same code - only the type passed when
// the account is created differs - so a property can move between them by
// connecting a new account:
//   standard - the owner runs a full Stripe account of their own; no
//              platform fees.
//   express  - the owner fills in one Stripe-hosted form; Stripe charges the
//              platform a monthly fee per active account plus payout fees.

export type ConnectType = "standard" | "express";
export const CONNECT_TYPES: ConnectType[] = ["standard", "express"];

export { connectedAccountFor, requestOptions } from "@/lib/stripe-connect-route";

async function ownedProperty(propertyId: string, ownerId: string) {
  const p = await prisma.property.findFirst({ where: { id: propertyId, ownerId } });
  if (!p) throw new Error("Property not found");
  return p;
}

export async function payoutAccountStatus(propertyId: string, ownerId: string) {
  const p = await ownedProperty(propertyId, ownerId);
  return {
    accountId: p.stripeAccountId,
    type: p.stripeAccountType,
    chargesEnabled: p.stripeChargesEnabled,
    state: !p.stripeAccountId ? "not_connected" : p.stripeChargesEnabled ? "ready" : "onboarding_incomplete",
  };
}

// Creates the owner's account if there is none yet (or the type changed
// before onboarding finished), and returns a fresh Stripe onboarding link.
// Account links expire after a few minutes, so one is made per click.
export async function startPayoutOnboarding(
  propertyId: string,
  ownerId: string,
  type: ConnectType,
  country: string,
  appUrl: string
): Promise<{ url: string }> {
  if (!CONNECT_TYPES.includes(type)) throw new Error("Choose Standard or Express.");
  if (!/^[A-Z]{2}$/.test(country)) throw new Error("Choose the owner's country.");
  const p = await ownedProperty(propertyId, ownerId);
  const stripe = stripeApi();

  let accountId = p.stripeAccountId;
  const typeChanged = accountId && p.stripeAccountType !== type && !p.stripeChargesEnabled;
  if (!accountId || typeChanged) {
    const account = await stripe.accounts.create({
      type,
      country,
      metadata: { propertyId: p.id, purpose: "city_tax" },
      ...(type === "express"
        ? { capabilities: { card_payments: { requested: true }, transfers: { requested: true } } }
        : {}),
    });
    accountId = account.id;
    await prisma.property.update({
      where: { id: p.id },
      data: { stripeAccountId: accountId, stripeAccountType: type, stripeChargesEnabled: false },
    });
  }

  const base = `${appUrl.replace(/\/$/, "")}/properties/${p.id}`;
  const link = await stripe.accountLinks.create({
    account: accountId!,
    type: "account_onboarding",
    refresh_url: `${base}?payout=refresh`,
    return_url: `${base}?payout=return`,
  });
  return { url: link.url };
}

// Asks Stripe whether the owner's account can take payments yet. Called when
// the owner returns from onboarding, from the settings panel, and from the
// account.updated webhook.
export async function refreshPayoutAccount(accountId: string): Promise<boolean> {
  const account = await stripeApi().accounts.retrieve(accountId);
  const ready = !!account.charges_enabled && !!account.details_submitted;
  await prisma.property.updateMany({ where: { stripeAccountId: accountId }, data: { stripeChargesEnabled: ready } });
  return ready;
}

// Stops routing this property's payments to the owner's account. The Stripe
// account itself is left alone (it may hold history and money); it can be
// reconnected by starting onboarding again with the same type.
export async function disconnectPayoutAccount(propertyId: string, ownerId: string): Promise<void> {
  await ownedProperty(propertyId, ownerId);
  await prisma.property.update({
    where: { id: propertyId },
    data: { stripeAccountId: null, stripeAccountType: null, stripeChargesEnabled: false },
  });
}
