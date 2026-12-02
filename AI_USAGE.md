# AI Usage & Engineering Review (`AI_USAGE.md`)

## Tools Used
- **Antigravity (Gemini 4 Hydrogen)** for architecture planning, TypeScript/SQL scaffolding, test authoring, and documentation drafting.

## Delegation vs. Line-by-Line Review
- **Delegated to AI:** Workspace boilerplate (`package.json`, `tsconfig`, Vite React UI components, OpenAPI YAML skeleton, Docker Compose wiring).
- **Reviewed & Designed Line-by-Line:**
  - `apps/api/src/db/migrations/001_init.sql` (constraints, partial indexes, append-only ledger trigger)
  - `apps/api/src/metering/generation-gate.ts` (advisory + row lock ordering, idempotency, overage split calculation)
  - `apps/api/src/metering/rate-limit.ts` (Redis Lua atomic check-before-increment)
  - `apps/api/src/webhooks/ssrf.ts` (IPv4-mapped IPv6 bypasses, metadata range blocking)
  - `apps/api/src/providers/registry.ts` (license compatibility check on failover)
  - `apps/api/tests/integration/acceptance.test.ts` (adversarial concurrency & acceptance test assertions)

## Concrete Cases Where Initial AI Output / Design Was Subtly Wrong and Caught

### Case 1: Idempotency Check Ordering vs. Rate-Limit / Parallel-Limit Contention
- **The subtle bug:** In the initial draft of `POST /v1/generations`, `Idempotency-Key` deduplication happened inside the same flow *after* checking `activeCount >= plan.parallelLimit`, and without an advisory lock separating concurrent identical retries. That meant if a client retried a request while already at the parallel limit (e.g., Starter at 3/3 active jobs), the retry would be wrongly rejected with `429 parallel_limit_reached` instead of returning the original `202` job! Furthermore, two simultaneous retries before commit could race on `INSERT INTO idempotency_keys`.
- **How it was caught & fixed:** Reviewing Scenario 6 alongside Scenario 4 showed that idempotency lookup **must** run first under `pg_advisory_xact_lock(hash(account_id, idempotency_key))` *before* parallel-limit and credit checks. Now concurrent retries wait a few milliseconds on the advisory lock and return the exact cached `202` response without hitting parallel limits or double-charging.

### Case 2: IPv4-Mapped IPv6 SSRF Bypass & Overage Boundary Splitting
- **The subtle bugs:**
  1. The first pass of the SSRF validator checked `net.isIPv4` and basic `::1`/`fc00::/7` for IPv6, which would have allowed `http://[::ffff:169.254.169.254]/latest/meta-data/` or `http://[::ffff:7f00:1]/` to pass IPv6 checks because `net.isIPv6('::ffff:169.254.169.254')` is `true` while `net.isIPv4` is `false`.
  2. For Growth plan overage (`2,000` credit allowance), charging `overageDelta = creditCost` whenever `oldUsed >= 2000` missed the boundary transition (e.g., `1,995` used + `14` credit `full_ownership` job = `5` allowance credits + `9` overage credits, not `14` overage credits).
- **How they were caught & fixed:** Added `normalizeIpv4Mapped()` in `apps/api/src/webhooks/ssrf.ts` to extract both dotted and hex-encoded `::ffff:` addresses and run them through `isBlockedIpv4()`, and rewrote the Growth overage formula in `generation-gate.ts` as `Math.max(0, newUsed - allowance) - Math.max(0, oldUsed - allowance)` with unit + integration tests.
