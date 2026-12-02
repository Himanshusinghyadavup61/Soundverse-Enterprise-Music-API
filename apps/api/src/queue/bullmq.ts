import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import type { WebhookDeliveryJobPayload } from '../webhooks/delivery.js';

export const GENERATION_QUEUE_NAME = 'soundverse-generations';
export const WEBHOOK_QUEUE_NAME = 'soundverse-webhooks';

export interface GenerationQueuePayload {
  generationId: string;
}

export function createRedisClient(redisUrl: string): Redis {
  return new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });
}

export function createQueues(connection: Redis) {
  const generationQueue = new Queue<GenerationQueuePayload>(GENERATION_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      removeOnComplete: 500,
      removeOnFail: 500,
    },
  });

  const webhookQueue = new Queue<WebhookDeliveryJobPayload>(WEBHOOK_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      removeOnComplete: 500,
      removeOnFail: 500,
    },
  });

  return { generationQueue, webhookQueue };
}
