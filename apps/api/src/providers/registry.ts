import type { KeyMode, LicenseLevel } from '@soundverse/shared';
import type { AppConfig } from '../config.js';
import { FalMiniMaxProvider } from './fal-minimax.js';
import { MockMusicProvider } from './mock.js';
import {
  ProviderError,
  type GenerateMusicRequest,
  type GenerateMusicResult,
  type MusicProvider,
} from './types.js';

export class ProviderRegistry {
  public readonly mockProvider: MockMusicProvider;
  private readonly liveProviders: MusicProvider[];
  private readonly allowMockInLive: boolean;

  constructor(config: AppConfig, customLiveProviders?: MusicProvider[]) {
    this.mockProvider = new MockMusicProvider({
      latencyMs: config.mockLatencyMs,
      failureRate: config.mockFailureRate,
    });
    this.allowMockInLive = config.allowMockInLive;

    if (customLiveProviders) {
      this.liveProviders = customLiveProviders;
    } else {
      const providers: MusicProvider[] = [
        new FalMiniMaxProvider({
          id: 'fal-primary',
          modelName: config.falModelPrimary,
          falKey: config.falKey,
          timeoutMs: config.providerTimeoutMs,
          // Primary enterprise agreement covers royalty_free, sync, and full_ownership
          supportedLicenses: ['royalty_free', 'sync', 'full_ownership'],
        }),
      ];

      if (config.falModelFailover && config.falModelFailover !== config.falModelPrimary) {
        providers.push(
          new FalMiniMaxProvider({
            id: 'fal-failover',
            modelName: config.falModelFailover,
            falKey: config.falKey,
            timeoutMs: config.providerTimeoutMs,
            // Example rights restriction: legacy model only cleared for royalty_free & sync,
            // NEVER full_ownership — proving we never silently downgrade rights on failover!
            supportedLicenses: ['royalty_free', 'sync'],
          }),
        );
      }

      this.liveProviders = providers;
    }
  }

  /**
   * Executes generation against the appropriate provider chain.
   * - Test keys ALWAYS use the mock provider (never touch paid model).
   * - Live keys ONLY fail over to providers cleared for the requested license level.
   */
  async execute(mode: KeyMode, req: GenerateMusicRequest): Promise<GenerateMusicResult> {
    if (mode === 'test') {
      return this.mockProvider.generate(req);
    }

    const candidates: MusicProvider[] = this.liveProviders.filter((p) =>
      p.supportedLicenses.includes(req.license),
    );

    if (this.allowMockInLive) {
      candidates.push(this.mockProvider);
    }

    if (candidates.length === 0) {
      throw new ProviderError(
        'no_license_compatible_provider',
        `No configured live provider supports license '${req.license}'.`,
        false,
      );
    }

    let lastError: unknown;
    for (const provider of candidates) {
      try {
        return await provider.generate(req);
      } catch (err) {
        lastError = err;
        // Stop immediately on cancellation or non-retryable config error unless failover helps
        if (req.signal?.aborted) {
          throw err;
        }
        if (err instanceof ProviderError && !err.retryable) {
          // If FAL_KEY is missing, don't bother hitting another FAL endpoint unless allowMockInLive
          if (err.code === 'provider_not_configured') {
            continue;
          }
          throw err;
        }
      }
    }

    if (lastError instanceof Error) {
      throw lastError;
    }
    throw new ProviderError('all_providers_failed', 'All license-compatible providers failed.', true);
  }
}
