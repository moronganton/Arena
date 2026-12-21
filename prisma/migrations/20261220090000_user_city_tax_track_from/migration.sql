-- City tax follow-up starts counting stays from this date (when payment links
-- started going to guests), so stays from before - paid by bank transfer or
-- never asked - don't fill the unpaid lists. Nullable: unset keeps the
-- previous behaviour (last 6 months).
ALTER TABLE "User" ADD COLUMN "cityTaxTrackFrom" TIMESTAMP(3);
