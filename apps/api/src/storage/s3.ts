import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { AppConfig } from '../config.js';

export interface AudioStorage {
  ensureBucket(): Promise<void>;
  uploadAudio(key: string, body: Buffer, contentType: string): Promise<void>;
  getSignedAudioUrl(key: string, ttlSeconds?: number): Promise<{ url: string; expiresAt: string }>;
}

export class S3AudioStorage implements AudioStorage {
  private readonly internalClient: S3Client;
  private readonly publicClient: S3Client;
  private readonly bucket: string;
  private readonly defaultTtlSeconds: number;
  private bucketReady = false;

  constructor(config: AppConfig) {
    this.bucket = config.s3Bucket;
    this.defaultTtlSeconds = config.audioUrlTtlSeconds;

    const baseOpts = {
      region: config.s3Region,
      forcePathStyle: config.s3ForcePathStyle,
      credentials: {
        accessKeyId: config.s3AccessKey,
        secretAccessKey: config.s3SecretKey,
      },
    };

    this.internalClient = new S3Client({
      ...baseOpts,
      endpoint: config.s3Endpoint,
    });

    this.publicClient = new S3Client({
      ...baseOpts,
      endpoint: config.s3PublicEndpoint,
    });
  }

  async ensureBucket(): Promise<void> {
    if (this.bucketReady) return;
    try {
      await this.internalClient.send(new HeadBucketCommand({ Bucket: this.bucket }));
      this.bucketReady = true;
    } catch {
      try {
        await this.internalClient.send(new CreateBucketCommand({ Bucket: this.bucket }));
        this.bucketReady = true;
      } catch (err: unknown) {
        // Ignore race condition where another process created the bucket concurrently
        const msg = String(err);
        if (msg.includes('BucketAlreadyOwnedByYou') || msg.includes('BucketAlreadyExists')) {
          this.bucketReady = true;
          return;
        }
        throw err;
      }
    }
  }

  async uploadAudio(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.ensureBucket();
    await this.internalClient.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  async getSignedAudioUrl(
    key: string,
    ttlSeconds = this.defaultTtlSeconds,
  ): Promise<{ url: string; expiresAt: string }> {
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
    });
    const url = await getSignedUrl(this.publicClient, command, { expiresIn: ttlSeconds });
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    return { url, expiresAt };
  }
}
