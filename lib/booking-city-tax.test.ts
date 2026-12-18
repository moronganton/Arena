import { test } from "node:test";
import assert from "node:assert/strict";
import { cityTaxFromPriceDetails } from "./booking-city-tax";

test("reads Booking.com's city tax from Smoobu price details (real samples)", () => {
  assert.equal(cityTaxFromPriceDetails("DPH - EUR 23.14\r\nmestská daň - EUR 30"), 30);
  assert.equal(cityTaxFromPriceDetails("DPH - EUR 11.96\r\nmestskÃ¡ daÅˆ - EUR 10.5"), 10.5); // double-encoded label
});

test("ignores VAT and other charges, and empty input", () => {
  assert.equal(cityTaxFromPriceDetails("DPH - EUR 23.14"), null);
  assert.equal(cityTaxFromPriceDetails("Cleaning fee - EUR 40"), null);
  assert.equal(cityTaxFromPriceDetails(""), null);
  assert.equal(cityTaxFromPriceDetails(null), null);
});

test("other channels' city tax labels and comma decimals", () => {
  assert.equal(cityTaxFromPriceDetails("City tax - EUR 7,50"), 7.5);
  assert.equal(cityTaxFromPriceDetails("Tourist tax - EUR 4\nKurtaxe - EUR 2"), 6);
});
