import { createHash } from 'node:crypto';
import type { BillingApiConfigYaml } from '../../config/schema.js';

export const RATE_LIMIT_BUDGETS = ['source-ip', 'service', 'account', 'catalog', 'oauth', 'admin', 'stripe-notifications',
  'paypal-notifications', 'apple-notifications', 'metronome-notifications', 'google-play-notifications'] as const;

export function rateLimitConfiguration(config: Pick<BillingApiConfigYaml, 'rateLimits' | 'redis' | 'http'>) {
  const { storage, postgres, sourceIp, service, account, catalog, notifications } = config.rateLimits;
  const namespace = storage === 'postgres' ? postgres.namespace : config.redis.namespace;
  const policy = {
    version: 1,
    storage,
    namespace,
    windowMs: 60000,
    oauth: 30, admin: 600,
    sourceIp, service, account, catalog, notifications,
    trustProxyHops: config.http.trustProxyHops,
    redis: storage === 'redis' ? { url: config.redis.url, mode: config.redis.mode } : undefined,
    maxPartitions: storage === 'postgres' ? 131072 : undefined,
    postgresRecovery: storage === 'postgres' ? { markerVersion: 1, quarantineMs: 60000 } : undefined
  };
  return { storage, namespace, fingerprint: createHash('sha256').update(JSON.stringify(policy)).digest('hex') };
}
