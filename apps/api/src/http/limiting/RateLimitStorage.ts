import type { Store } from 'express-rate-limit';
import { configService } from '../../config.js';
import type { BillingApiConfigYaml } from '../../config/schema.js';
import { createKnexConfig } from '../../db/knex.js';
import { BillingRateLimitRuntime } from './BillingRateLimitRuntime.js';
import type { RateLimitRuntime } from './RateLimitRuntime.js';

export const rateLimitRuntime: RateLimitRuntime = new BillingRateLimitRuntime(
  {
    rateLimits: configService.get<BillingApiConfigYaml['rateLimits']>('rateLimits'),
    redis: configService.get<BillingApiConfigYaml['redis']>('redis'),
    database: configService.get<BillingApiConfigYaml['database']>('database'),
    http: configService.get<BillingApiConfigYaml['http']>('http')
  }, createKnexConfig()
);

export function rateLimitStore(budget: string): Store {
  return rateLimitRuntime.store(budget);
}
