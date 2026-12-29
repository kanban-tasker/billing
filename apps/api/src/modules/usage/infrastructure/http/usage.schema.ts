import { z } from 'zod';

const optionalString = (max: number) => z.string().max(max).nullish().transform((value) => value ?? undefined);

export const usageQuoteSchema = z.object({
  accountId: z.string().min(1),
  accountType: z.enum(['user', 'team', 'organization', 'workspace']).optional(),
  meterCode: z.string().trim().toLowerCase().regex(/^[a-z0-9_]+$/).optional(),
  featureKey: z.string().min(1).max(160),
  quantity: z.coerce.number().int().positive().optional(),
  estimatedInputTokens: z.coerce.number().int().nonnegative().optional(),
  estimatedOutputTokens: z.coerce.number().int().nonnegative().optional(),
  metadata: z.record(z.string(), z.unknown()).optional()
});

export const usageReserveSchema = usageQuoteSchema.extend({
  idempotencyKey: z.string().min(1).max(255),
  ttlSeconds: z.coerce.number().int().positive().max(3600).optional()
});

export const usageCommitSchema = z.object({
  reservationId: z.string().min(1),
  idempotencyKey: z.string().min(1).max(255).optional(),
  actualQuantity: z.coerce.number().int().nonnegative().optional(),
  providerRequestId: optionalString(240),
  model: optionalString(160),
  inputTokens: z.coerce.number().int().nonnegative().optional(),
  cachedInputTokens: z.coerce.number().int().nonnegative().optional(),
  cacheWriteTokens: z.coerce.number().int().nonnegative().optional(),
  outputTokens: z.coerce.number().int().nonnegative().optional(),
  pricingPolicyVersion: optionalString(80),
  metadata: z.record(z.string(), z.unknown()).optional()
});

export const usageReleaseSchema = z.object({
  reservationId: z.string().min(1),
  reason: z.string().max(500).optional()
});

export const meterSchema = z.object({
  meterCode: z.string().trim().toLowerCase().regex(/^[a-z0-9_]{2,120}$/),
  displayName: z.string().min(1).max(240),
  unitName: z.string().min(1).max(80).optional(),
  enabled: z.boolean().optional()
});

export const grantSchema = z.object({
  meterCode: z.string().trim().toLowerCase().regex(/^[a-z0-9_]+$/).optional(),
  grantType: z.enum(['monthly_subscription', 'purchased_topup', 'admin_grant', 'promo']),
  amount: z.coerce.number().int().positive(),
  sourceType: z.string().max(120).optional(),
  sourceId: z.string().max(240).optional(),
  periodStart: z.string().datetime().optional(),
  periodEnd: z.string().datetime().optional(),
  expiresAt: z.string().datetime().optional(),
  metadata: z.record(z.string(), z.unknown()).optional()
});
