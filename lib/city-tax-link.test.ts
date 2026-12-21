import { test } from "node:test";
import assert from "node:assert/strict";

import { cityTaxLinkToken, reservationIdFromCityTaxToken, cityTaxPaymentUrl } from "./city-tax-link";

process.env.AUTH_SECRET = "test-secret"; // read lazily, when a link is made

test("a token round-trips to its reservation", () => {
  const t = cityTaxLinkToken("cmabc123xyz");
  assert.equal(reservationIdFromCityTaxToken(t), "cmabc123xyz");
});

test("a guessed or altered token is rejected", () => {
  const t = cityTaxLinkToken("cmabc123xyz");
  assert.equal(reservationIdFromCityTaxToken(t.replace("cmabc123xyz", "cmabc123xyy")), null);
  assert.equal(reservationIdFromCityTaxToken("cmabc123xyz.AAAAAAAAAAAAAAAA"), null);
  assert.equal(reservationIdFromCityTaxToken("no-dot"), null);
});

test("the payment URL is on host24, not Stripe", () => {
  assert.match(cityTaxPaymentUrl("cmabc123xyz", "https://app.host24.ai/"), /^https:\/\/app\.host24\.ai\/pay\/city-tax\/cmabc123xyz\.[\w-]{16}$/);
});
