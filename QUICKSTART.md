# Quickstart (Under 5 Minutes)

Get your first AI-generated track using a **test** API key (`sv_test_...`) — zero model spend, zero allowance consumed, full pipeline exercised (API -> Postgres -> Redis/BullMQ -> Worker -> S3/MinIO signed URL).

## 1. Start the Platform

```bash
cp .env.example .env
docker compose up --build -d
```

Services available:
- **Developer Dashboard:** http://localhost:5173
- **API Base URL:** http://localhost:3000
- **Interactive API Docs:** http://localhost:3000/docs

## 2. Sign Up, Verify Email & Log In

```bash
# Create account (returns verification_token in dev mode and logs the link)
curl -s -X POST http://localhost:3000/auth/signup \
  -H "Content-Type: application/json" \
  -d '{
    "email": "dev@example.com",
    "password": "StrongPassword123!",
    "name": "Alex Rivera",
    "account_name": "Acme Apps"
  }' | jq .
```

Copy the `verification_token` from the response (or server logs via `docker compose logs api`):

```bash
curl -s -X POST http://localhost:3000/auth/verify-email \
  -H "Content-Type: application/json" \
  -d '{"token": "<PASTE_VERIFICATION_TOKEN>"}'

# Log in and capture session token
SESSION_TOKEN=$(curl -s -X POST http://localhost:3000/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email": "dev@example.com", "password": "StrongPassword123!"}' | jq -r .token)
```

## 3. Create a Test API Key

```bash
API_KEY=$(curl -s -X POST http://localhost:3000/dashboard-api/keys \
  -H "Authorization: Bearer $SESSION_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Quickstart Test Key",
    "mode": "test",
    "scopes": ["generations:write", "generations:read", "usage:read"]
  }' | jq -r .secret)

echo "Save this key (shown once): $API_KEY"
```

## 4. Generate Your First Song

```bash
JOB_ID=$(curl -s -X POST http://localhost:3000/v1/generations \
  -H "Authorization: Bearer $API_KEY" \
  -H "Idempotency-Key: quickstart-001" \
  -H "Content-Type: application/json" \
  -d '{
    "prompt": "uplifting acoustic pop for a travel vlog, warm guitars",
    "duration_sec": 30,
    "license": "royalty_free",
    "instrumental": true,
    "metadata": { "customer_ref": "vid_8812" }
  }' | jq -r .id)

echo "Queued job: $JOB_ID"
```

## 5. Poll Until Done & Download Signed Audio

```bash
curl -s http://localhost:3000/v1/generations/$JOB_ID \
  -H "Authorization: Bearer $API_KEY" | jq .
```

Once `status` is `"succeeded"`, open `output.audio_url` in your browser or download it with `curl -L "<audio_url>" -o track.wav`. The signed URL expires automatically after `AUDIO_URL_TTL_SECONDS` (default 900s).

## 6. Verifying Webhook Signatures

Every webhook request includes `X-Soundverse-Signature: t=<unix_ts>,v1=<hex_hmac>`.
Always verify the HMAC-SHA256 digest of `"${t}.${rawBody}"` using your endpoint's `whsec_...` secret **and** reject timestamps older than 5 minutes to defeat replay attacks (implemented in `verifyWebhookSignature` in `packages/shared/src/webhook-sign.ts`).
