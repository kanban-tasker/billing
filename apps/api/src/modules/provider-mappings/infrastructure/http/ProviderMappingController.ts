import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { TYPES } from '../../../../di/types.js';
import { badRequest } from '../../../../http/errors.js';
import { ProviderMappingService } from '../../application/ProviderMappingService.js';
import { providerMappingSchema, providerMappingUpdateSchema } from './providerMapping.schema.js';

@injectable()
export class ProviderMappingController {
  constructor(@inject(TYPES.ProviderMappingService) private readonly mappings: ProviderMappingService) {}

  list = async (_req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.mappings.list() });
  };

  create = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = providerMappingSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    const mapping = await this.mappings.create(parsed.data, { admin: req.adminIdentity, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
    res.status(201).json(mapping);
  };

  update = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = providerMappingUpdateSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.json(await this.mappings.update(String(req.params.id), parsed.data, { admin: req.adminIdentity, ipAddress: req.ip, userAgent: req.headers['user-agent'] }));
  };
}
