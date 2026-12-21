import type Stripe from "stripe";

// Which Stripe account a property's city tax is paid into. Kept free of
// imports so both lib/city-tax.ts and lib/stripe-connect.ts can use it.

// The owner's connected account, or null for the platform account. Only once
// Stripe says the account can take charges - a half-finished onboarding must
// not swallow a guest's payment attempt.
export function connectedAccountFor(p: { stripeAccountId?: string | null; stripeChargesEnabled?: boolean | null }): string | null {
  return p.stripeAccountId && p.stripeChargesEnabled ? p.stripeAccountId : null;
}

export function requestOptions(accountId: string | null | undefined): Stripe.RequestOptions | undefined {
  return accountId ? { stripeAccount: accountId } : undefined;
}
