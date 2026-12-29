import type { UsageEventDto, UsageOutboxDto } from '@billing/types';
import type { WorkLease } from '../../jobs/domain/WorkLease.js';

export interface UsageExportClaim {
  outbox: UsageOutboxDto;
  event: UsageEventDto;
  claim: WorkLease;
}
