import type { LicenseLevel } from '@soundverse/shared';
import {
  ProviderError,
  type GenerateMusicRequest,
  type GenerateMusicResult,
  type MusicProvider,
} from './types.js';

export interface MockProviderOptions {
  id?: string;
  modelName?: string;
  latencyMs?: number;
  failureRate?: number;
  supportedLicenses?: readonly LicenseLevel[];
}

/**
 * Generates a valid PCM WAV audio buffer with gentle harmonic chords so
 * downloaded/presigned audio URLs are genuinely playable in browsers & players.
 */
export function synthesizeWavAudio(durationSec: number): Buffer {
  const sampleRate = 22050;
  const numChannels = 1;
  const bitsPerSample = 16;
  // Cap synthesized mock file duration at 30s to keep storage lightweight while realistic
  const renderSec = Math.max(1, Math.min(durationSec, 30));
  const numSamples = Math.floor(sampleRate * renderSec);
  const dataSize = numSamples * numChannels * (bitsPerSample / 8);
  const buffer = Buffer.alloc(44 + dataSize);

  // RIFF/WAVE header
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20); // PCM format
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28);
  buffer.writeUInt16LE(numChannels * (bitsPerSample / 8), 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  // Gentle Cmaj7 -> Am7 progression frequencies
  const chords = [
    [261.63, 329.63, 392.0, 493.88],
    [220.0, 261.63, 329.63, 392.0],
    [174.61, 220.0, 261.63, 349.23],
    [196.0, 246.94, 293.66, 392.0],
  ];

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const chordIdx = Math.floor(t / 2) % chords.length;
    const chord = chords[chordIdx];

    let sample = 0;
    for (const freq of chord) {
      sample += Math.sin(2 * Math.PI * freq * t) * 0.15;
    }

    // Smooth fade-in and fade-out
    const envIn = Math.min(1, t / 0.15);
    const envOut = Math.min(1, (renderSec - t) / 0.25);
    const amp = sample * envIn * envOut * 32767;
    buffer.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(amp))), 44 + i * 2);
  }

  return buffer;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ProviderError('provider_aborted', 'Job was canceled or timed out.', false));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new ProviderError('provider_aborted', 'Job was canceled or timed out.', false));
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class MockMusicProvider implements MusicProvider {
  public readonly id: string;
  public readonly modelName: string;
  public readonly supportedLicenses: readonly LicenseLevel[];
  private latencyMs: number;
  private failureRate: number;

  constructor(opts: MockProviderOptions = {}) {
    this.id = opts.id ?? 'mock';
    this.modelName = opts.modelName ?? 'soundverse/mock-music-v1';
    this.latencyMs = opts.latencyMs ?? 300;
    this.failureRate = opts.failureRate ?? 0;
    this.supportedLicenses = opts.supportedLicenses ?? [
      'royalty_free',
      'sync',
      'full_ownership',
    ];
  }

  setBehavior(opts: { latencyMs?: number; failureRate?: number }) {
    if (opts.latencyMs !== undefined) this.latencyMs = opts.latencyMs;
    if (opts.failureRate !== undefined) this.failureRate = opts.failureRate;
  }

  async generate(req: GenerateMusicRequest): Promise<GenerateMusicResult> {
    // Allow deterministic test directives inside prompt for test suites
    const latencyMatch = req.prompt.match(/\[mock:latency=(\d+)\]/i);
    const waitMs = latencyMatch ? Math.min(Number(latencyMatch[1]), 30_000) : this.latencyMs;

    if (/\[mock:timeout\]/i.test(req.prompt)) {
      await sleepWithAbort(Math.min(waitMs, 100), req.signal);
      throw new ProviderError('provider_timeout', 'Mock music model timed out mid-generation.', true);
    }

    await sleepWithAbort(waitMs, req.signal);

    if (/\[mock:fail\]/i.test(req.prompt) || Math.random() < this.failureRate) {
      throw new ProviderError(
        'provider_execution_failed',
        'Mock music model returned an internal synthesis error.',
        true,
      );
    }

    const audioBuffer = synthesizeWavAudio(req.durationSec);
    return {
      audioBuffer,
      format: 'wav',
      contentType: 'audio/wav',
      actualDurationSec: Number(req.durationSec.toFixed(2)),
      model: this.modelName,
    };
  }
}
