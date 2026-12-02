# Architecture Decisions & Scenario Resolutions

## Core Decisions (Trade-offs & Reversibility)

### 1. PostgreSQL Row-Level & Advisory Locking for Billing & Concurrency Limits
- **Options considered:** (a) Redis distributed locks (Redlock), (b) Optimistic concurrency with retries, (c) PostgreSQL `SELECT ... FOR UPDATE` on `accounts` + `billing_periods` combined with `pg_advisory_xact_lock` for idempotency.
- **Choice:** PostgreSQL row/advisory locking inside a single ACID transaction (`createGenerationJobAtomically`).
- **Trade-off:** Serializes concurrent `POST /v1/generations` writes *for the same account* (~5–15ms per job insert), which limits single-tenant burst creation throughput to ~100–200 req/s per account, while keeping cross-account throughput completely parallel.
- **What would change my mind:** If a single enterprise tenant needed >1,000 concurrent job creations per second, I would shard credit buckets or use Redis Lua atomic credit reservations flushed asynchronously to Postgres.

### 2. Rejecting at Parallel Limit (`429`) Instead of Queuing Excess Requests
- **Options considered:** (a) Accept into a secondary wait-queue, (b) Reject immediately with `429 parallel_limit_reached`.
- **Choice:** Reject immediately with `429 parallel_limit_reached` and rate-limit headers.
- **Trade-off:** Clients must retry on `429`, rather than fire-and-forget. However, rejecting immediately prevents unbounded queue buildup, prevents silent credit exhaustion from queued retries, and matches the assignment's explicit error example (`code: "parallel_limit_reached"`).
- **What would change my mind:** Enterprise customers paying for a dedicated burst queue SLA.

### 3. Append-Only `usage_ledger` Enforced by PostgreSQL Trigger
- **Options considered:** (a) Application-convention insert-only table, (b) Event-sourced ledger with DB trigger + reconciled `billing_periods` summary row.
- **Choice:** Strict DB trigger (`trg_usage_ledger_immutable`) raising an exception on any `UPDATE`/`DELETE`, paired with `billing_periods` updated in the same transaction.
- **Trade-off:** Refunds require compensating negative rows (`entry_type = 'refund'`) and historical corrections require adjustments rather than row edits. Gives finance an immutable, reconcilable audit trail.
- **What would change my mind:** Partitioning/archiving old billing periods after multi-year retention.

### 4. Immediate Key Revocation Without Auth Cache vs. Short TTL Cache
- **Options considered:** (a) 30s Redis cache for API key lookups, (b) Direct indexed PostgreSQL lookup on `key_hash`.
- **Choice:** Direct indexed `key_hash` lookup in Postgres on every `/v1/*` request.
- **Trade-off:** Adds ~1ms DB query per API call, but guarantees Scenario 2 ("a revoked key fails on its very next request") with zero cache-invalidation race conditions across multiple API replicas.
- **What would change my mind:** At >20k RPS, switch to Redis key lookup with synchronous `PUBLISH`/`DEL` invalidation on revoke.

### 5. Zero-Downtime Key Rotation via Configurable Grace Period
- **Options considered:** (a) Immediately revoke old key on rotate, (b) Keep old key valid until `expires_at` (default 24h, configurable `grace_period_seconds`).
- **Choice:** Dual-active grace window (`expires_at = NOW() + gracePeriodSeconds`).
- **Trade-off:** Slightly wider exposure window if rotating due to compromise (mitigated by explicit `Revoke` or `grace_period_seconds: 0`). Ensures Scenario 3 zero-downtime rollouts in customer CI/CD.
- **What would change my mind:** Requiring separate "emergency rotate" vs "scheduled rotate" endpoints.

### 6. License-Aware Provider Failover (No Silent Rights Downgrade)
- **Options considered:** (a) Fail over blindly to any available music model, (b) Fail over only to providers explicitly cleared for the requested `license`.
- **Choice:** `ProviderRegistry` filters failover candidates by `supportedLicenses.includes(req.license)`.
- **Trade-off:** Higher failure rate if a high-tier license (`full_ownership`) has no backup provider with matching commercial rights, but protects customers and Soundverse from shipping audio under false legal rights.
- **What would change my mind:** Onboarding a second provider contractually cleared for `full_ownership`.

### 7. Atomic Dual-Window Rate Limiter in Redis Lua
- **Options considered:** (a) Separate `INCR` calls in JS for hour and day, (b) Single atomic Redis Lua script checking both windows before incrementing.
- **Choice:** Single Lua script (`CONSUME_LUA`).
- **Trade-off:** Tight coupling to Redis availability (fails closed with `503` if Redis is down), but guarantees rejected hourly requests never burn daily quota and holds exact limits under concurrent bursts.
- **What would change my mind:** Requiring degraded DB fallback rate-limiting during Redis outages.

### 8. Durable Worker Recovery via Postgres Heartbeats + Sweeper
- **Options considered:** (a) Rely purely on BullMQ stalled job settings, (b) Postgres `generation_jobs` source of truth + periodic `heartbeat_at` + `recoverOrphanedJobs` sweeper.
- **Choice:** BullMQ for fast dispatch + Postgres heartbeat sweeper for crash recovery.
- **Trade-off:** Slightly more DB write traffic (heartbeat every 2s per active job), but guarantees jobs survive both worker `SIGKILL` crashes and Redis restarts.
- **What would change my mind:** Migrating to Temporal if workflows grow multi-stage.

---

## Assumptions & Ambiguities Resolved

1. **Test keys & plan limits:** Test keys (`sv_test_...`) never call paid models and never consume monthly credit allowance (`credits_charged: 0`), **but** still enforce plan parallel limits, hourly/daily rate limits, scopes, and plan license entitlements (consistent with Sandbox having `parallel=1`, `60/hr`, `royalty_free`).
2. **Refund policy on failure & cancel:** `failed` jobs automatically refund full credits (`entry_type = 'refund'`) idempotently. Canceling a `queued` job refunds full credits; canceling a `running` job aborts the provider and stops the job without refund because external model compute already started.
3. **Plan changes:** Only `/admin/accounts/:id/plan` (protected by `X-Admin-Secret`) can change an account's plan without a deploy, preventing tenants from self-upgrading for free via the dashboard session.
4. **Polling vs Rate Limits (Scenario 14):** `GET /v1/generations/{id}` does **not** count toward `parallel_limit` (only active `queued`/`running` jobs do), while all `/v1/*` requests count toward `requests_per_hour` / `requests_per_day` with explicit `X-RateLimit-*` headers.

---

## Behaviour Chosen for Each Acceptance Scenario

1. **Secret never retrievable again:** Secret is returned once in `POST /dashboard-api/keys` and `POST /dashboard-api/keys/:id/rotate`; DB stores only `HMAC-SHA256(pepper, secret)` and `prefix`.
2. **Revoked key fails immediately:** `revoked_at` is checked directly in Postgres on every request (`401 api_key_revoked`).
3. **Zero-downtime key rotation:** Rotation creates a new key and sets a 24h (configurable) `expires_at` on the old key so in-flight integrations see zero errors.
4. **20 concurrent Starter requests:** Row-locked account gate admits 3 (`202`) and rejects 17 (`429 parallel_limit_reached`) with rate-limit headers.
5. **5 credits left + 10 concurrent `royalty_free` requests:** Account lock + `billing_periods FOR UPDATE` ensures total accepted jobs never exceed 5 credits; excess gets `429 parallel_limit_reached` or `402 allowance_exceeded`.
6. **Idempotency-Key retries & mismatch:** `pg_advisory_xact_lock` serializes concurrent retries so all 3 return the identical `202` job with 1 debit; reusing the key with a different payload returns `422 idempotency_key_reused_with_different_payload`.
7. **Model timeout/error mid-job:** Job transitions to `failed`, credits are refunded in `usage_ledger`, and `generation.failed` webhook is enqueued.
8. **Cross-tenant job lookup:** Query scopes `WHERE id = $1 AND account_id = $2`; returns `404 generation_not_found` to prevent job ID enumeration.
9. **Quickstart with test key:** Sandbox account signs up, verifies email, creates `sv_test_...`, runs `POST /v1/generations`, polls to `succeeded`, receives expiring S3 presigned WAV URL, `credits_charged = 0`.
10. **Webhook downtime + replay attack:** Down endpoint retries with exponential backoff in BullMQ and succeeds upon recovery; captured payload replayed 24h later fails `verifyWebhookSignature` with `timestamp_expired`.
11. **Metadata SSRF (`169.254.169.254`):** Blocked synchronously at registration and pre-delivery (`400 ssrf_blocked_webhook_url`).
12. **Growth (1,500 used) downgraded to Starter mid-month:** Immediate hard stop (`1500 >= 200`); new live calls return `402 allowance_exceeded` and `full_ownership` returns `403 license_not_in_plan`.
13. **Starter requesting `full_ownership`:** Rejected with `403 license_not_in_plan`.
14. **Polling 1/sec at parallel limit:** `GET /v1/generations/{id}` succeeds (`200`) while `POST /v1/generations` is blocked at the parallel limit (`429`).

---

## Scope Cuts

- **Could-haves cut:** Stripe overage invoicing, standalone published TypeScript/Python SDK, and MCP server wrapper were cut to keep the 2-day scope focused on concurrency correctness, security, and full acceptance test coverage.
