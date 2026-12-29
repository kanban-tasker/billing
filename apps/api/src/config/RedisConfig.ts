import { z } from 'zod';

export const RedisConfigSchema = z
  .object({
    url: z.string().url().default('redis://127.0.0.1:6379'),
    mode: z.enum(['standalone', 'cluster']).default('standalone'),
    namespace: z
      .string()
      .regex(/^[a-zA-Z0-9:_-]{1,80}$/)
      .default('billing-development'),
    authentication: z.enum(['local', 'password', 'entra']).default('local'),
    allowUnauthenticatedDevelopment: z.boolean().default(false),
    username: z.string().optional(),
    password: z.string().optional(),
    tlsServerName: z.string().min(1).optional(),
    connectTimeoutMs: z.number().int().min(100).max(30000).default(5000),
    commandTimeoutMs: z.number().int().min(100).max(10000).default(1000),
    maxReconnectAttempts: z.number().int().min(0).max(100).default(10)
  })
  .superRefine((value, context) => {
    const url = new URL(value.url);
    const reject = (message: string) => context.addIssue({ code: 'custom', message });
    if (!['redis:', 'rediss:'].includes(url.protocol)) reject('Redis URL must use redis or rediss.');
    if (url.username || url.password || url.search || url.hash) {
      reject('Redis URL must not contain credentials, query parameters, or fragments.');
    }
    if (value.mode === 'cluster' && url.pathname && url.pathname !== '/' && url.pathname !== '/0') {
      reject('Redis cluster supports database zero only.');
    }
    if (value.authentication === 'entra' && url.protocol !== 'rediss:') reject('Entra Redis requires TLS.');
    if (value.authentication === 'password' && !value.password) reject('Password authentication requires a password.');
    if (value.authentication !== 'password' && (value.password || value.username)) {
      reject('Redis password credentials require explicit password authentication.');
    }
    if (value.tlsServerName && url.protocol !== 'rediss:') reject('TLS server name requires a rediss URL.');
  });

export type RedisConfig = z.infer<typeof RedisConfigSchema>;
