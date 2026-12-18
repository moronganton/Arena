-- The city tax the booking channel itself calculated for a reservation (e.g.
-- Booking.com's "mestská daň" line, read from Smoobu's price details). Used
-- for the guest's city tax payment link instead of rate x nights x guests,
-- which can differ from what the guest was shown.
--
-- Nullable: existing rows stay valid and fall back to the property rate until
-- the next Smoobu sync fills it in.
ALTER TABLE "Reservation" ADD COLUMN "cityTaxAmount" DOUBLE PRECISION;
