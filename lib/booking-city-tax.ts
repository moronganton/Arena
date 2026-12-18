// The city tax a channel itself calculated for a booking, read from Smoobu's
// "price-details" text. For Booking.com stays it carries one line per extra
// charge, e.g. "DPH - EUR 23.14\r\nmestská daň - EUR 30" ("mestská daň" is
// Slovak for city tax; DPH is VAT, already included in the price). Taking the
// channel's own figure means host24 asks the guest for exactly what
// Booking.com showed them - right guest count, right rate - instead of
// recomputing it from a fixed rate that can differ per listing.
//
// Smoobu sometimes returns the label double-encoded ("mestskÃ¡ daÅˆ"), so
// names are matched on their unaccented stems.
const CITY_TAX_LABEL = /mestsk|city[\s_-]*tax|tourist[\s_-]*tax|kurtaxe|ortstaxe|taxe\s+de\s+s|tassa\s+di\s+soggiorno|ubytovan|occupancy\s+tax|local\s+tax/i;
const LINE = /^(.*?)\s*-\s*([A-Z]{3})\s*(-?\d+(?:[.,]\d+)?)\s*$/;

export function cityTaxFromPriceDetails(priceDetails: string | null | undefined): number | null {
  if (!priceDetails) return null;
  let total = 0;
  let found = false;
  for (const raw of priceDetails.split(/\r?\n/)) {
    const m = LINE.exec(raw.trim());
    if (!m || !CITY_TAX_LABEL.test(m[1])) continue;
    const amount = Number(m[3].replace(",", "."));
    if (!Number.isFinite(amount)) continue;
    total += amount;
    found = true;
  }
  return found ? Math.round(total * 100) / 100 : null;
}
