import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { TYPES } from '../../../../di/types.js';
import { badRequest } from '../../../../http/errors.js';
import { ServiceClientService } from '../../application/ServiceClientService.js';
import { serviceClientSchema, serviceClientUpdateSchema } from './serviceClient.schema.js';

@injectable()
export class ServiceClientController {
  constructor(@inject(TYPES.ServiceClientService) private readonly clients: ServiceClientService) {}

  list = async (_req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.clients.list() });
  };

  create = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = serviceClientSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.status(201).json(await this.clients.create(parsed.data, { admin: req.adminIdentity, ipAddress: req.ip, userAgent: req.headers['user-agent'] }));
  };

  rotateSecret = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json(await this.clients.rotateSecret(String(req.params.id), { admin: req.adminIdentity, ipAddress: req.ip, userAgent: req.headers['user-agent'] }));
  };

  update = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = serviceClientUpdateSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.json(await this.clients.update(String(req.params.id), parsed.data, { admin: req.adminIdentity, ipAddress: req.ip, userAgent: req.headers['user-agent'] }));
  };
}
