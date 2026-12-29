import type { UsageEventDto } from '@billing/types';

export interface UsageMeteringSink {
  readonly sink: 'none' | 'metronome';
  exportEvent(event: UsageEventDto, signal?: AbortSignal): Promise<void>;
}
