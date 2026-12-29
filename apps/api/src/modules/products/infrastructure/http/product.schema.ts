import { z } from 'zod';

export const productSchema = z.object({
  productCode: z.string().trim().min(2).max(120).regex(/^[a-z0-9_]+$/),
  name: z.string().trim().min(1).max(240),
  description: z.string().trim().max(5000).nullish(),
  defaultProvider: z.enum(['stripe', 'paypal', 'apple', 'google_play']).default('stripe'),
  enabled: z.boolean().default(true)
});

export const productUpdateSchema = productSchema.partial().omit({ productCode: true });
