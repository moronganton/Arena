import { test } from "node:test";
import assert from "node:assert/strict";
import { quoteCityTax } from "./city-tax";

const property = { cityTaxPerNight: 3.5, currency: "EUR", cityTaxLogic: "per_person_per_night" };
const stay = { checkIn: new Date("2027-03-24T00:00:00Z"), checkOut: new Date("2027-03-29T00:00:00Z"), adults: 2 };

test("Booking.com's own city tax wins over the property rate (29th floor: 5 nights x 2 x 3.00 = 30)", () => {
  const q = quoteCityTax(property, { ...stay, cityTaxAmount: 30 });
  assert.equal(q?.amountCents, 3000);
  assert.match(q!.description, /booking channel/);
});

test("without it, the property rate is the fallback (5 x 2 x 3.50 = 35)", () => {
  assert.equal(quoteCityTax(property, { ...stay, cityTaxAmount: null })?.amountCents, 3500);
  assert.equal(quoteCityTax(property, stay)?.amountCents, 3500);
});

test("Booking.com's amount needs no property rate", () => {
  assert.equal(quoteCityTax({ ...property, cityTaxPerNight: null }, { ...stay, cityTaxAmount: 30 })?.amountCents, 3000);
});

test("no channel amount and no property rate: no city tax", () => {
  assert.equal(quoteCityTax({ ...property, cityTaxPerNight: null }, { ...stay, cityTaxAmount: null }), null);
});
