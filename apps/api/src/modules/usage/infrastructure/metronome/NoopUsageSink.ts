import { injectable } from 'inversify';
import type { UsageEventDto } from '@billing/types';
import type { UsageMeteringSink } from '../../domain/UsageMeteringSink.js';

@injectable()
export class NoopUsageSink implements UsageMeteringSink {
  readonly sink = 'none' as const;

  exportEvent(_event: UsageEventDto): Promise<void> {
    return Promise.resolve();
  }
}
