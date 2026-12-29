import type { z } from 'zod';
import type { serviceIdentitySchema, serviceIdentityUpdateSchema } from '../infrastructure/http/serviceIdentity.schema.js';

export type ServiceIdentityCreateInput = z.infer<typeof serviceIdentitySchema>;
export type ServiceIdentityUpdateInput = z.infer<typeof serviceIdentityUpdateSchema>;
