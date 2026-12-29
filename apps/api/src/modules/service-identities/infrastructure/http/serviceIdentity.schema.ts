import { z } from 'zod';

export const serviceIdentitySchema = z.object({
  externalClientId: z.string().trim().min(1).max(240),
  externalSubject: z.string().trim().max(240).nullish(),
  displayName: z.string().trim().min(1).max(240),
  productCode: z.string().trim().min(1),
  allowedScopes: z.array(z.string().min(1)).min(1),
  enabled: z.boolean().default(true)
});
export const serviceIdentityUpdateSchema = serviceIdentitySchema.partial();
