import type { z } from 'zod';
import type { putEntitlementsSchema } from '../infrastructure/http/entitlement.schema.js';

export type ReplaceEntitlementsInput = z.infer<typeof putEntitlementsSchema>;
