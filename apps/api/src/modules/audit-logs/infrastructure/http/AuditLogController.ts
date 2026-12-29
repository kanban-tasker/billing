import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { TYPES } from '../../../../di/types.js';
import { AuditLogService } from '../../application/AuditLogService.js';

@injectable()
export class AuditLogController {
  constructor(@inject(TYPES.AuditLogService) private readonly auditLogs: AuditLogService) {}

  list = async (_req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.auditLogs.listRecent() });
  };
}
