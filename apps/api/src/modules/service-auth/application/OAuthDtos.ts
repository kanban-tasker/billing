import type { z } from 'zod';
import type { tokenRequestSchema } from '../infrastructure/http/oauth.schema.js';

export type OAuthTokenRequest = z.infer<typeof tokenRequestSchema>;
