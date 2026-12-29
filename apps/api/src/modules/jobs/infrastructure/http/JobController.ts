import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { TYPES } from '../../../../di/types.js';
import { JobService } from '../../application/JobService.js';

@injectable()
export class JobController {
  constructor(@inject(TYPES.JobService) private readonly jobs: JobService) {}

  list = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({
      items: await this.jobs.list({
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        jobType: typeof req.query.jobType === 'string' ? req.query.jobType : undefined
      })
    });
  };
}
