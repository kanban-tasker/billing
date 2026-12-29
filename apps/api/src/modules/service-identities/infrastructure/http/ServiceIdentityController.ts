import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { TYPES } from '../../../../di/types.js';
import { badRequest } from '../../../../http/errors.js';
import { ServiceIdentityService } from '../../application/ServiceIdentityService.js';
import { serviceIdentitySchema, serviceIdentityUpdateSchema } from './serviceIdentity.schema.js';

@injectable()
export class ServiceIdentityController {
  constructor(@inject(TYPES.ServiceIdentityService) private readonly identities: ServiceIdentityService) {}

  list = async (_req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.identities.list() });
  };

  create = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = serviceIdentitySchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.status(201).json(await this.identities.create(parsed.data, { admin: req.adminIdentity, ipAddress: req.ip, userAgent: req.headers['user-agent'] }));
  };

  update = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = serviceIdentityUpdateSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.json(await this.identities.update(String(req.params.id), parsed.data, { admin: req.adminIdentity, ipAddress: req.ip, userAgent: req.headers['user-agent'] }));
  };
}
