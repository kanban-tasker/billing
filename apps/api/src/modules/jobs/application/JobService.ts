import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import type { JobQueue } from '../domain/JobQueue.js';

@injectable()
export class JobService {
  constructor(@inject(TYPES.JobQueue) private readonly jobs: JobQueue) {}

  list(filters: { status?: string | undefined; jobType?: string | undefined }) {
    return this.jobs.list(filters);
  }
}
