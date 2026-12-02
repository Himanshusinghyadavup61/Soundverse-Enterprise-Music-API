import type { LicenseLevel } from '@soundverse/shared';
import {
  ProviderError,
  type GenerateMusicRequest,
  type GenerateMusicResult,
  type MusicProvider,
} from './types.js';

export interface FalMiniMaxOptions {
  id: string;
  modelName: string;
  falKey: string;
  timeoutMs: number;
  supportedLicenses: readonly LicenseLevel[];
}

interface FalQueueSubmitResponse {
  request_id: string;
  status_url: string;
  response_url: string;
}

interface FalQueueStatusResponse {
  status: 'IN_QUEUE' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
  error?: string;
}

interface FalMusicOutput {
  audio?: {
    url?: string;
    content_type?: string;
  };
  audio_file?: {
    url?: string;
    content_type?: string;
  };
}

/**
 * Adapter for MiniMax Music models hosted on fal.ai queue REST API.
 * Uses queue.fal.run directly with AbortSignal support so jobs can be canceled or timed out cleanly.
 */
export class FalMiniMaxProvider implements MusicProvider {
  public readonly id: string;
  public readonly modelName: string;
  public readonly supportedLicenses: readonly LicenseLevel[];
  private readonly falKey: string;
  private readonly timeoutMs: number;

  constructor(opts: FalMiniMaxOptions) {
    this.id = opts.id;
    this.modelName = opts.modelName;
    this.falKey = opts.falKey;
    this.timeoutMs = opts.timeoutMs;
    this.supportedLicenses = opts.supportedLicenses;
  }

  async generate(req: GenerateMusicRequest): Promise<GenerateMusicResult> {
    if (!this.falKey) {
      throw new ProviderError(
        'provider_not_configured',
        'FAL_KEY is not configured for live music generation.',
        false,
      );
    }

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = req.signal
      ? AbortSignal.any([req.signal, timeoutSignal])
      : timeoutSignal;

    const payload: Record<string, unknown> = {
      prompt: req.prompt,
      is_instrumental: req.instrumental,
    };

    let submitRes: Response;
    try {
      submitRes = await fetch(`https://queue.fal.run/${this.modelName}`, {
        method: 'POST',
        headers: {
          Authorization: `Key ${this.falKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal,
      });
    } catch (err) {
      if (signal.aborted) {
        throw new ProviderError('provider_timeout', 'fal.ai request timed out or was aborted.', true);
      }
      throw new ProviderError('provider_network_error', `fal.ai network error: ${String(err)}`, true);
    }

    if (!submitRes.ok) {
      const errText = await submitRes.text().catch(() => '');
      const retryable = submitRes.status >= 500 || submitRes.status === 429;
      throw new ProviderError(
        `provider_http_${submitRes.status}`,
        `fal.ai submit failed (${submitRes.status}): ${errText.slice(0, 300)}`,
        retryable,
      );
    }

    const queued = (await submitRes.json()) as FalQueueSubmitResponse;

    // Poll queue status until COMPLETED
    while (true) {
      if (signal.aborted) {
        throw new ProviderError('provider_timeout', 'fal.ai generation timed out or canceled.', true);
      }

      await new Promise((r) => setTimeout(r, 1500));

      const statusRes = await fetch(queued.status_url, {
        headers: { Authorization: `Key ${this.falKey}` },
        signal,
      });

      if (!statusRes.ok) {
        if (statusRes.status >= 500) continue;
        throw new ProviderError(
          `provider_http_${statusRes.status}`,
          `fal.ai status polling failed (${statusRes.status}).`,
          true,
        );
      }

      const statusData = (await statusRes.json()) as FalQueueStatusResponse;
      if (statusData.status === 'COMPLETED') {
        break;
      }
      if (statusData.status === 'FAILED') {
        throw new ProviderError(
          'provider_execution_failed',
          statusData.error || 'fal.ai generation failed.',
          true,
        );
      }
    }

    const resultRes = await fetch(queued.response_url, {
      headers: { Authorization: `Key ${this.falKey}` },
      signal,
    });
    if (!resultRes.ok) {
      throw new ProviderError(
        `provider_http_${resultRes.status}`,
        `fal.ai result fetch failed (${resultRes.status}).`,
        true,
      );
    }

    const output = (await resultRes.json()) as FalMusicOutput;
    const audioUrl = output.audio?.url ?? output.audio_file?.url;
    if (!audioUrl) {
      throw new ProviderError(
        'provider_invalid_response',
        'fal.ai response did not include an audio URL.',
        true,
      );
    }

    const audioRes = await fetch(audioUrl, { signal });
    if (!audioRes.ok) {
      throw new ProviderError(
        'provider_audio_download_failed',
        `Failed to download generated audio (${audioRes.status}).`,
        true,
      );
    }

    const arrayBuf = await audioRes.arrayBuffer();
    const audioBuffer = Buffer.from(arrayBuf);
    const contentType = output.audio?.content_type || 'audio/mpeg';
    const format = contentType.includes('wav') ? 'wav' : 'mp3';

    return {
      audioBuffer,
      format,
      contentType,
      actualDurationSec: req.durationSec,
      model: this.modelName,
    };
  }
}
