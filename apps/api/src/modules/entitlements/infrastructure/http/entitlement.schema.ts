import { z } from 'zod';

export const entitlementValueSchema = z.union([z.boolean(), z.number(), z.string(), z.null(), z.record(z.string(), z.unknown()), z.array(z.unknown())]);
export const putEntitlementsSchema = z.object({
  entitlements: z.record(z.string().min(1), entitlementValueSchema)
});
