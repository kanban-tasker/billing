import { z } from 'zod';

const priceVariantCode = z.string().trim().toLowerCase().min(1).max(120).regex(/^[a-z0-9_]+$/);
const currency = z.string().trim().toLowerCase().length(3).regex(/^[a-z]{3}$/);

export const providerMappingSchema = z.object({
  productCode: z.string().min(1),
  planCode: z.string().min(1),
  provider: z.enum(['stripe', 'paypal', 'apple', 'google_play']).default('stripe'),
  priceVariantCode: priceVariantCode.default('default'),
  providerProductId: z.string().nullish(),
  providerPriceId: z.string().min(1),
  lookupKey: z.string().nullish(),
  currency: currency.default('usd'),
  unitAmount: z.number().int().nullish(),
  active: z.boolean().default(true),
  metadata: z.unknown().default({})
});

export const providerMappingUpdateSchema = z.object({
  productCode: z.string().min(1).optional(),
  planCode: z.string().min(1).optional(),
  provider: z.enum(['stripe', 'paypal', 'apple', 'google_play']).optional(),
  priceVariantCode: priceVariantCode.optional(),
  providerProductId: z.string().nullish(),
  providerPriceId: z.string().min(1).optional(),
  lookupKey: z.string().nullish(),
  currency: currency.optional(),
  unitAmount: z.number().int().nullish(),
  active: z.boolean().optional(),
  metadata: z.unknown().optional()
});
