# Soundverse Enterprise API Platform

Self-serve developer API and console for asynchronous AI music generation with strict multi-tenant isolation, concurrency-safe plan limits, an append-only billing ledger, idempotent mutations, signed webhooks, and S3-backed expiring audio delivery.

## One-Command Startup

```bash
cp .env.example .env
docker compose up --build
```

Or using `Makefile`:

```bash
make demo   # builds & starts Postgres, Redis, MinIO, API, Worker, Web, then runs the full test suite
```

### Local Development (Without Docker for App Processes)

If Postgres (port 5432), Redis (port 6379), and MinIO (port 9000) are running via `docker compose up -d postgres redis minio`:

```bash
npm install
npm run build
npm run migrate
npm run dev:api      # http://localhost:3000
npm run dev:worker   # background generation + webhook worker
npm run dev:web      # http://localhost:5173
```

To run tests:

```bash
npm run test:unit         # Pure unit tests (no external DB/Redis needed)
npm test                  # Full unit + integration/concurrency suite (requires Postgres & Redis)
```

---

## Architecture Overview

```
                   +-----------------------+
                   |   React/Vite Web UI   | :5173
                   +-----------+-----------+
                               |
                               v
+-------------+    +-----------------------+    +------------------+
| API Clients +--->+   Fastify API (:3000) +--->+  Redis (Lua RL   |
| Bearer Key  |    | Auth / Gate / Routes  |    |  + BullMQ Queue) |
+-------------+    +-----------+-----------+    +--------+---------+
                               |                         |
                               v                         v
                   +-----------------------+    +------------------+
                   |  PostgreSQL 16        |<---+  Worker Process  |
                   |  - Row-locked Gate    |    |  - Heartbeat     |
                   |  - Append-only Ledger |    |  - Failover      |
                   |  - Idempotency Keys   |    |  - Webhook Retry |
                   +-----------------------+    +--------+---------+
                                                         |
                                     +-------------------+-------------------+
                                     v                                       v
                          +--------------------+                  +--------------------+
                          |  Music Providers   |                  |   MinIO / S3       |
                          |  - Mock (test/dev) |                  |   Signed Expiring  |
                          |  - fal.ai MiniMax  |                  |   Audio URLs       |
                          +--------------------+                  +--------------------+
```

### Key Modules

- `packages/shared/` — Plan definitions, credit calculation, error shapes, HMAC webhook signing/verification.
- `apps/api/src/auth/` — Password hashing (`scrypt`), signed sessions, SHA-256+pepper API keys, immediate revocation, zero-downtime grace-period rotation, and RBAC (`owner`, `developer`, `viewer`).
- `apps/api/src/metering/` — Atomic Redis Lua rate limiter (hour + day), PostgreSQL advisory/row-locked generation gate (`createGenerationJobAtomically`), idempotency deduplication, and strictly append-only `usage_ledger` (enforced via DB trigger).
- `apps/api/src/providers/` — `MockMusicProvider` (playable synthesized WAV + configurable latency/failures) and `FalMiniMaxProvider` (`fal.ai` queue REST API) orchestrated by a license-aware `ProviderRegistry`.
- `apps/api/src/webhooks/` — Strict SSRF guard (blocks metadata, loopback, private CIDRs, DNS rebinding) and durable BullMQ retry dispatcher.
- `apps/api/src/queue/` — BullMQ worker + `recoverOrphanedJobs` sweeper so jobs survive worker crashes/restarts.
- `apps/web/` — Developer console (sign-up/login, API keys, usage per-key/per-day, playground, webhooks, team RBAC, audit log, admin plan switcher).

---

## Honest Status Table

| Feature / Requirement | Status | Notes |
| --- | --- | --- |
| Accounts (signup, email verify log, login, dashboard) | **Works** | `scrypt` passwords, HMAC session cookies + Bearer session tokens. |
| API Keys (show-once, list, revoke, zero-downtime rotate, test/live, scopes) | **Works** | Secrets never stored; rotation grants configurable grace window on previous key. |
| Async Generation API (`POST`, `GET`, list, `cancel`) | **Works** | Real `fal.ai` MiniMax adapter + playable WAV mock; `cancel` refunds queued jobs. |
| Limits & Metering (concurrency-safe plans, rate headers, append-only ledger) | **Works** | Row-locked Postgres gate + DB-enforced immutable `usage_ledger` + Redis Lua rate limits. |
| Idempotency (`Idempotency-Key`) | **Works** | Advisory-locked per `(account_id, key)`; concurrent retries return same `202` job; mismatch returns `422`. |
| Webhooks (signed, retries, SSRF & replay protection) | **Works** | `t=...,v1=...` HMAC-SHA256, BullMQ exponential backoff, blocks `169.254.169.254` & private IPs. |
| Docs (`openapi.yaml`, `/docs`, `QUICKSTART.md`) | **Works** | Scalar interactive docs served at `/docs` and `/openapi.json`. |
| Usage view (per key, per day, reconciliation) | **Works** | Queries `usage_ledger` directly and verifies `billing_periods` balance. |
| Audit log | **Works** | Records key create/rotate/revoke, team changes, webhooks, and plan switches. |
| Provider failover | **Works (unit-tested)** | License-compatible failover chain in `ProviderRegistry`; live failover requires `FAL_KEY`. |
| Team members with 2+ roles | **Works** | Three roles (`owner`, `developer`, `viewer`) enforced in RBAC middleware & UI. |
| Real `fal.ai` MiniMax execution | **Partial** | Implemented in `FalMiniMaxProvider`; end-to-end live run requires a funded `FAL_KEY` in `.env`. |
| Stripe overage billing / TypeScript SDK / MCP server | **Missing (Cut)** | Explicitly deferred as Could-haves; overage is metered in `usage_ledger` for downstream invoicing. |
