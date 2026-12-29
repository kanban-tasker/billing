import { z } from 'zod';

export const serviceClientSchema = z.object({
  clientId: z.string().trim().min(3).max(160).regex(/^[a-zA-Z0-9_.:-]+$/),
  productCode: z.string().trim().min(1),
  allowedScopes: z.array(z.string().min(1)).min(1),
  enabled: z.boolean().default(true)
});
export const serviceClientUpdateSchema = serviceClientSchema.partial().omit({ clientId: true });
