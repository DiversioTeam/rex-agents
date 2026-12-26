# payments-api

An invented service for the `rex-agents` recordings. It charges a card through a payment provider and tries again when the provider answers with a 504.

- `src/charge.js` charges an order and retries.
- `docs/provider-notes.md` says what the provider does with a request it has seen before.
- `node --test` runs the tests. One fails: that is the bug the recordings are about.

Nothing here is real: no provider, no card, no customer.
