import type { TimelineEventDto } from '@billing/types';
import type { TimelineEventInput, TimelineFilters } from '../application/TimelineDtos.js';

export interface TimelineRepository {
  append(input: TimelineEventInput): Promise<TimelineEventDto>;
  list(filters: TimelineFilters): Promise<TimelineEventDto[]>;
}
