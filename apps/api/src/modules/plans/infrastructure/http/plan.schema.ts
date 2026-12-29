import { z } from 'zod';

export const planSchema = z.object({
  planCode: z.string().trim().min(1).max(120).regex(/^[a-z0-9_]+$/),
  displayName: z.string().trim().min(1).max(240),
  description: z.string().trim().max(5000).nullish(),
  billingInterval: z.enum(['free', 'month', 'year', 'one_time', 'usage']),
  purchaseEntitlementPolicy: z.enum(['keep', 'manual_review', 'revoke_on_full_refund']).default('manual_review'),
  disputeEntitlementPolicy: z.enum(['manual_review', 'suspend_on_dispute', 'revoke_on_lost_dispute']).default('manual_review'),
  public: z.boolean().default(true),
  sortOrder: z.number().int().default(0),
  enabled: z.boolean().default(true)
});

export const planUpdateSchema = planSchema.partial().omit({ planCode: true });
