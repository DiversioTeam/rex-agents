import { randomUUID } from "node:crypto";

/**
 * Charges an order through the provider. A 504 is tried again, up to three times.
 * `provider.charge({ key, order, amount })` answers `{ status }`.
 */
export async function charge(provider, order) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const key = randomUUID();
    const answer = await provider.charge({ key, order: order.id, amount: order.amount });
    if (answer.status !== 504) return answer;
  }
  return { status: 504 };
}
