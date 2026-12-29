import type { z } from 'zod';
import type { providerMappingSchema, providerMappingUpdateSchema } from '../infrastructure/http/providerMapping.schema.js';

export type ProviderMappingCreateInput = z.infer<typeof providerMappingSchema>;
export type ProviderMappingUpdateInput = z.infer<typeof providerMappingUpdateSchema>;
