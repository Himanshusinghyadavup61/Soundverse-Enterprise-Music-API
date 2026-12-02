import { describe, expect, it } from 'vitest';
import {
  calculateCreditCost,
  signWebhookPayload,
  verifyWebhookSignature,
} from '@soundverse/shared';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { ProviderError, type MusicProvider } from '../../src/providers/types.js';
import { loadConfig } from '../../src/config.js';
import { validateWebhookUrl } from '../../src/webhooks/ssrf.js';
import { assertPermission } from '../../src/auth/rbac.js';

describe('Plan & credit calculation', () => {
  it('charges per started 60s block for live keys and 0 for test keys', () => {
    expect(calculateCreditCost('royalty_free', 30, 'live')).toBe(1);
    expect(calculateCreditCost('royalty_free', 60, 'live')).toBe(1);
    expect(calculateCreditCost('royalty_free', 61, 'live')).toBe(2);
    expect(calculateCreditCost('sync', 90, 'live')).toBe(12);
    expect(calculateCreditCost('full_ownership', 121, 'live')).toBe(42);
    expect(calculateCreditCost('full_ownership', 121, 'test')).toBe(0);
  });
});

describe('Webhook signing & replay protection (Scenario 10)', () => {
  const secret = 'whsec_test_secret_123';
  const payload = JSON.stringify({ id: 'del_1', type: 'generation.succeeded' });

  it('verifies a fresh valid signature', () => {
    const now = 1_760_000_000;
    const header = signWebhookPayload(secret, payload, now);
    const res = verifyWebhookSignature({
      secret,
      rawBody: payload,
      signatureHeader: header,
      nowSeconds: now + 30,
    });
    expect(res.valid).toBe(true);
  });

  it('rejects a captured payload re-sent a day later', () => {
    const capturedAt = 1_760_000_000;
    const header = signWebhookPayload(secret, payload, capturedAt);
    const res = verifyWebhookSignature({
      secret,
      rawBody: payload,
      signatureHeader: header,
      nowSeconds: capturedAt + 86400,
    });
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('timestamp_expired');
  });

  it('rejects tampered body', () => {
    const now = 1_760_000_000;
    const header = signWebhookPayload(secret, payload, now);
    const res = verifyWebhookSignature({
      secret,
      rawBody: payload + ' ',
      signatureHeader: header,
      nowSeconds: now,
    });
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('signature_mismatch');
  });
});

describe('SSRF protection (Scenario 11)', () => {
  it('blocks AWS metadata IP http://169.254.169.254/latest/meta-data/', async () => {
    await expect(
      validateWebhookUrl('http://169.254.169.254/latest/meta-data/', { skipDnsLookup: true }),
    ).rejects.toMatchObject({ code: 'ssrf_blocked_webhook_url', statusCode: 400 });
  });

  it('blocks loopback, private RFC1918, IPv6 ULA, and embedded credentials', async () => {
    const blocked = [
      'http://127.0.0.1:8080/hook',
      'http://localhost:3000/hook',
      'http://10.0.0.5/internal',
      'http://172.16.0.10/internal',
      'http://192.168.1.1/admin',
      'http://[::1]/hook',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'https://user:pass@example.com/hook',
      'file:///etc/passwd',
    ];
    for (const url of blocked) {
      await expect(validateWebhookUrl(url, { skipDnsLookup: true })).rejects.toThrow();
    }
  });

  it('allows valid public HTTPS webhook URLs', async () => {
    const parsed = await validateWebhookUrl('https://hooks.acme.example/soundverse', {
      skipDnsLookup: true,
    });
    expect(parsed.hostname).toBe('hooks.acme.example');
  });
});

describe('Provider failover & license rights enforcement', () => {
  it('routes test keys strictly to mock provider without calling live providers', async () => {
    let liveCalled = 0;
    const fakeLive: MusicProvider = {
      id: 'fake-live',
      modelName: 'paid/model',
      supportedLicenses: ['royalty_free', 'sync', 'full_ownership'],
      async generate() {
        liveCalled += 1;
        throw new Error('Should never be called for test keys');
      },
    };
    const registry = new ProviderRegistry(loadConfig({ mockLatencyMs: 1 }), [fakeLive]);
    const res = await registry.execute('test', {
      jobId: 'gen_1',
      prompt: 'acoustic guitar',
      durationSec: 5,
      instrumental: true,
      license: 'royalty_free',
    });
    expect(liveCalled).toBe(0);
    expect(res.model).toBe('soundverse/mock-music-v1');
  });

  it('fails over to license-compatible backup provider when primary fails', async () => {
    const failingPrimary: MusicProvider = {
      id: 'primary',
      modelName: 'provider-a/v2',
      supportedLicenses: ['royalty_free', 'sync', 'full_ownership'],
      async generate() {
        throw new ProviderError('provider_timeout', 'Timed out', true);
      },
    };
    const compatibleBackup: MusicProvider = {
      id: 'backup',
      modelName: 'provider-b/v1',
      supportedLicenses: ['royalty_free', 'sync'],
      async generate() {
        return {
          audioBuffer: Buffer.from('mp3'),
          format: 'mp3',
          contentType: 'audio/mpeg',
          actualDurationSec: 30,
          model: 'provider-b/v1',
        };
      },
    };

    const registry = new ProviderRegistry(loadConfig(), [failingPrimary, compatibleBackup]);

    // Sync is supported by backup -> failover succeeds
    const syncRes = await registry.execute('live', {
      jobId: 'gen_sync',
      prompt: 'test',
      durationSec: 30,
      instrumental: true,
      license: 'sync',
    });
    expect(syncRes.model).toBe('provider-b/v1');

    // full_ownership is NOT supported by backup -> refuses silent downgrade and fails
    await expect(
      registry.execute('live', {
        jobId: 'gen_full',
        prompt: 'test',
        durationSec: 30,
        instrumental: true,
        license: 'full_ownership',
      }),
    ).rejects.toMatchObject({ code: 'provider_timeout' });
  });
});

describe('RBAC permissions', () => {
  it('enforces viewer vs developer vs owner permissions', () => {
    expect(() => assertPermission('viewer', 'usage:read')).not.toThrow();
    expect(() => assertPermission('viewer', 'keys:manage')).toThrow();
    expect(() => assertPermission('developer', 'keys:manage')).not.toThrow();
    expect(() => assertPermission('developer', 'team:manage')).toThrow();
    expect(() => assertPermission('owner', 'team:manage')).not.toThrow();
  });
});
