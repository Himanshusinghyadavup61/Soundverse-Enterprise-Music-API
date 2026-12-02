import type {
  GenerationJobDTO,
  GenerationStatus,
  KeyMode,
  LicenseLevel,
} from '@soundverse/shared';
import type { AudioStorage } from '../storage/s3.js';

export interface GenerationJobRow {
  id: string;
  account_id: string;
  api_key_id: string | null;
  billing_period_id: string;
  mode: KeyMode;
  status: GenerationStatus;
  prompt: string;
  duration_sec: number;
  license: LicenseLevel;
  instrumental: boolean;
  metadata: Record<string, unknown>;
  credits_charged: number;
  overage_charged: number;
  model: string | null;
  storage_key: string | null;
  output_duration_sec: number | null;
  output_format: 'mp3' | 'wav' | null;
  error_code: string | null;
  error_message: string | null;
  created_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
}

export async function mapJobRowToDto(
  row: GenerationJobRow,
  storage: AudioStorage,
): Promise<GenerationJobDTO> {
  const dto: GenerationJobDTO = {
    id: row.id,
    status: row.status,
    mode: row.mode,
    prompt: row.prompt,
    duration_sec: row.duration_sec,
    license: row.license,
    instrumental: row.instrumental,
    credits_charged: row.credits_charged,
    model: row.model,
    metadata: row.metadata ?? {},
    created_at: row.created_at.toISOString(),
    started_at: row.started_at ? row.started_at.toISOString() : null,
    completed_at: row.completed_at ? row.completed_at.toISOString() : null,
  };

  if (row.status === 'succeeded' && row.storage_key) {
    const signed = await storage.getSignedAudioUrl(row.storage_key);
    dto.output = {
      audio_url: signed.url,
      expires_at: signed.expiresAt,
      duration_sec: row.output_duration_sec ?? row.duration_sec,
      format: row.output_format ?? 'wav',
    };
  }

  if (row.status === 'failed' && row.error_code) {
    dto.error = {
      code: row.error_code,
      message: row.error_message || 'Generation failed.',
    };
  }

  return dto;
}
