# Notes on the payment provider

- A `504` means the provider's gateway gave up waiting. The charge may still have gone through.
- Every request carries an `Idempotency-Key`. A request with a key the provider has seen before is not charged again: the provider answers with the first result.
- A request with a new key is a new charge.
