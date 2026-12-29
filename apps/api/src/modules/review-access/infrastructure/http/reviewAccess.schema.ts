import { z } from 'zod';

const timestamp = z.string().datetime({ offset: true }).transform((value) => new Date(value));
const reasonCode = z.string().trim().min(3).max(80).regex(/^[a-z0-9._-]+$/);
const idempotencyKey = z.string().trim().min(8).max(240).regex(/^[A-Za-z0-9._:-]+$/);

export const createPlanAccessGrantSchema = z.object({
  externalAccountId: z.string().trim().min(1).max(240),
  accountType: z.enum(['user', 'team', 'organization', 'workspace']).default('user'),
  planCode: z.string().trim().min(1).max(120).regex(/^[a-z0-9_]+$/),
  grantType: z.enum(['store_review', 'support', 'promotion', 'employee']),
  storeContext: z.enum(['microsoft_store', 'app_store', 'play_store']).nullish(),
  startsAt: timestamp,
  expiresAt: timestamp,
  reasonCode,
  safeNote: z.string().trim().max(500).nullish(),
  idempotencyKey
});

export const createTestPurchaseAuthorizationSchema = z.object({
  externalAccountId: z.string().trim().min(1).max(240),
  accountType: z.enum(['user', 'team', 'organization', 'workspace']).default('user'),
  provider: z.enum(['apple', 'google_play']),
  providerEnvironment: z.enum(['sandbox', 'test']),
  providerProductId: z.string().trim().min(1).max(240),
  purchaseKind: z.enum(['subscription', 'consumable']),
  validFrom: timestamp,
  expiresAt: timestamp,
  maxDistinctTransactions: z.number().int().min(1).max(20),
  batchId: z.string().trim().min(1).max(120).regex(/^[A-Za-z0-9._:-]+$/),
  reasonCode,
  idempotencyKey
});

export const revokeReviewAccessSchema = z.object({
  expectedVersion: z.number().int().min(1),
  reasonCode
});

export const resolveReviewAccountSchema = z.object({
  externalAccountId: z.string().trim().min(1).max(240),
  createIfMissing: z.coerce.boolean().default(false)
});
