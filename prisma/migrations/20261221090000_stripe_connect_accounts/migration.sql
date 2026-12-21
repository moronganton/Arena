-- Stripe Connect: each property's city tax can be paid into its owner's own
-- Stripe account (and from there their own bank account). All nullable or
-- defaulted, so every existing property keeps paying into the platform
-- account until an owner account is connected.
ALTER TABLE "Property" ADD COLUMN "stripeAccountId" TEXT;
ALTER TABLE "Property" ADD COLUMN "stripeAccountType" TEXT;
ALTER TABLE "Property" ADD COLUMN "stripeChargesEnabled" BOOLEAN NOT NULL DEFAULT false;

-- Which connected account a city tax Checkout page lives on (null = platform).
ALTER TABLE "CityTaxCharge" ADD COLUMN "stripeAccountId" TEXT;
