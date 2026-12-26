import assert from "node:assert/strict";
import test from "node:test";
import { charge } from "../src/charge.js";

/** A provider that takes the money, and answers the first request with a 504 all the same. */
function slowProvider() {
  const seen = new Map();
  const charges = [];
  let calls = 0;
  return {
    charges,
    async charge({ key, order, amount }) {
      if (!seen.has(key)) {
        seen.set(key, { status: 200 });
        charges.push({ order, amount });
      }
      return ++calls === 1 ? { status: 504 } : seen.get(key);
    },
  };
}

test("an order is charged", async () => {
  const provider = slowProvider();
  assert.equal((await charge(provider, { id: 1042, amount: 4200 })).status, 200);
});

test("a retry after a 504 does not charge the card twice", async () => {
  const provider = slowProvider();
  await charge(provider, { id: 1042, amount: 4200 });
  assert.equal(provider.charges.length, 1);
});
