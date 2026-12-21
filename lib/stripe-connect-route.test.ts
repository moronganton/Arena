import { test } from "node:test";
import assert from "node:assert/strict";
import { connectedAccountFor, requestOptions } from "./stripe-connect-route";

test("payments go to the owner's account only once it can take charges", () => {
  assert.equal(connectedAccountFor({ stripeAccountId: "acct_1", stripeChargesEnabled: true }), "acct_1");
  assert.equal(connectedAccountFor({ stripeAccountId: "acct_1", stripeChargesEnabled: false }), null);
  assert.equal(connectedAccountFor({ stripeAccountId: null, stripeChargesEnabled: true }), null);
});

test("the platform account needs no Stripe-Account header", () => {
  assert.equal(requestOptions(null), undefined);
  assert.deepEqual(requestOptions("acct_1"), { stripeAccount: "acct_1" });
});
