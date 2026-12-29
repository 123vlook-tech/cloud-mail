# Durable marketing queue (staged testing)

This opt-in-only workflow is disabled for production dispatch by default. It introduces separate D1 tables, a durable draft/target ledger, atomic reservations, canonical mailbox deduplication, persistent global suppressions, signed Postal feedback and deterministic Message-IDs. No credentials or recipient lists belong in this repository.

- Rolling 24-hour ceiling per fixed sender domain: QQ-family 1,000, each identified other mailbox provider 500 (aliases grouped; unknown/custom domains share a conservative 500 bucket).
- Rolling one-hour ceiling across all four senders: 2,500, including reservations and unresolved attempts. A verified provider quota snapshot with 500 reserved for transactional mail expires after 10 minutes. The next round cannot start until 24 hours after the last completed or paused round; confirm any prior external marketing campaign completion time.
- No sender switching on failure. SMTP errors, timeouts, delayed/held/delivery-failed events, bounces and provider quota warnings pause rather than retry. Do not retry uncertain submissions; reconcile with Postal first.
- Use an independently pinned public RSA JWK from the actual Postal host in the Worker variable `marketing_postal_jwk`, and the exact HTTPS origin in `marketing_public_origin`. The administrator may copy a protected callback URL. Subscribe only to MessageSent, MessageDelayed, MessageDeliveryFailed, MessageHeld, MessageBounced, SendLimitApproaching and SendLimitExceeded. No link/open events. Unmatched signed message events are discarded.
- Initial real validation is limited to the administrator's own mailbox, once per fixed sender domain within 24h, with the sender's verified fixed address and provider usage check. Delivery callbacks must match the test's actual Message-ID and mailbox before a real round is eligible. Retain the disabled production flag during testing.
- A production switch (`marketing_queue_enabled=true`) and a separately configured minute Cron Trigger are not automatically enabled by the version upload script. The admin must verify provider permission, quota, callback and consolidated opt-out list and confirm each pilot round. Start control is capped at 20 through UI (100 maximum backend); continuation is intentionally not automatic without further verification. Do not use this to evade provider limits or spam controls.
- One-click unsubscribe uses an opaque token, GET confirmation and POST; it never changes service notifications. An exact matching reply headed 退订 or unsubscribe suppresses that mailbox. Never place recipient addresses in URL or public source.

## Local isolated testing

```
node --test mail-worker/test/queue-core.node.mjs
cd mail-worker
# use a local, synthetic wrangler-dev.toml with local UUIDs only
pnpm exec vitest run
cd ../mail-web
pnpm run build
```

Real callback, private mail configuration and delivery must still be verified in the owner's deployment before initiating a marketing round. No live campaign data is part of these tests.
