import type { z } from 'zod';
import type { serviceClientSchema, serviceClientUpdateSchema } from '../infrastructure/http/serviceClient.schema.js';

export type ServiceClientCreateInput = z.infer<typeof serviceClientSchema>;
export type ServiceClientUpdateInput = z.infer<typeof serviceClientUpdateSchema>;
