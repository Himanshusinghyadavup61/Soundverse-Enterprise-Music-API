import type { LicenseLevel } from '@soundverse/shared';

export interface GenerateMusicRequest {
  jobId: string;
  prompt: string;
  durationSec: number;
  instrumental: boolean;
  license: LicenseLevel;
  signal?: AbortSignal;
}

export interface GenerateMusicResult {
  audioBuffer: Buffer;
  format: 'mp3' | 'wav';
  contentType: string;
  actualDurationSec: number;
  model: string;
}

export class ProviderError extends Error {
  public readonly code: string;
  public readonly retryable: boolean;

  constructor(code: string, message: string, retryable = true) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.retryable = retryable;
  }
}

export interface MusicProvider {
  readonly id: string;
  readonly modelName: string;
  readonly supportedLicenses: readonly LicenseLevel[];
  generate(req: GenerateMusicRequest): Promise<GenerateMusicResult>;
}
