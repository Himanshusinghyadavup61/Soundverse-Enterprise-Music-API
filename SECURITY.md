# Threat Model (`SECURITY.md`)

This one-page threat model covers the multi-tenant security boundaries of the Soundverse Enterprise API Platform.

## Assets Protected
1. **Billing & Credit Integrity:** Account allowances, overage tracking, and the append-only `usage_ledger`.
2. **Tenant Data & Audio Outputs:** Generation prompts, metadata, job statuses, and signed audio files.
3. **API Keys & Webhook Secrets:** Developer bearer credentials and HMAC webhook signing keys.
4. **Internal Network & Cloud Metadata:** Host/container network services reachable from the webhook worker.

## Threats Mitigated

| Threat | Mitigation Implemented |
| --- | --- |
| **API key leak from DB/logs/dashboard** | Keys are hashed with `HMAC-SHA256(API_KEY_PEPPER, secret)` before storage. Full secrets are returned once at creation/rotation and never stored or logged. |
| **Stale revoked key still accepted** | Every `/v1/*` call validates `revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())` directly against indexed Postgres (no stale auth cache). |
| **Race conditions bypassing allowance or parallel limits** | `POST /v1/generations` serializes per-account checks under `SELECT ... FOR UPDATE` on `accounts` and `billing_periods`, and uses Redis Lua atomic counters for rate limits. |
| **Double-charging on client retries** | `Idempotency-Key` is serialized under `pg_advisory_xact_lock` per `(account_id, key)`; payload hashes are verified (`422` on mismatch). |
| **Cross-tenant IDOR (`gen_...`, `wh_...`)** | All tenant queries filter explicitly by `account_id = auth.accountId`; cross-tenant lookups return `404` to avoid ID enumeration. |
| **Privilege escalation on plans or RBAC** | Plan mutations are isolated to `/admin/accounts/:id/plan` guarded by timing-safe `X-Admin-Secret`. Team endpoints enforce `owner` / `developer` / `viewer` permissions. |
| **Webhook SSRF (e.g. AWS `169.254.169.254`)** | `validateWebhookUrl` blocks non-HTTP(S) schemes, embedded credentials, `localhost`, RFC1918, loopback, link-local/metadata IPv4 & IPv6 (including `::ffff:` mapped), and validates all resolved DNS IPs before connecting, with `redirect: 'manual'`. |
| **Webhook forgery & replay attacks** | Payloads are signed with `t=<unix>,v1=HMAC-SHA256(secret, "${t}.${body}")`; verification enforces `timingSafeEqual` and a 5-minute timestamp window. |
| **Ledger tampering** | Database trigger `trg_usage_ledger_immutable` blocks all `UPDATE` and `DELETE` statements on `usage_ledger`. |
| **Presigned audio URL leakage** | Audio is stored privately in S3/MinIO and exposed only via short-lived presigned URLs (`AUDIO_URL_TTL_SECONDS`, default 15 min). |

## What Was Not Protected (Known Residual Risks)

1. **DNS Rebinding TOCTOU at TCP Socket Layer:** While we re-run DNS resolution right before `fetch()`, Node's `fetch` resolves DNS independently a second time; in production, an egress proxy (e.g., Smokescreen) or custom `undici` `lookup` pinning the validated IP should be added.
2. **Brute-Force / Credential Stuffing on `/auth/login`:** Currently `/v1/*` is rate-limited per account, but `/auth/login` and `/auth/signup` lack IP-based rate limiting / CAPTCHA.
3. **CSRF on Cookie Auth:** Dashboard relies on `SameSite=Lax` cookies; production should add explicit CSRF tokens or move fully to short-lived Bearer tokens.
4. **Encryption at Rest for Webhook Secrets:** `webhook_endpoints.secret` is stored plaintext in Postgres (since workers need it to sign outgoing requests) rather than envelope-encrypted with KMS.
