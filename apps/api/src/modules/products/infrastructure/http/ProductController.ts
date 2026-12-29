import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { TYPES } from '../../../../di/types.js';
import { badRequest } from '../../../../http/errors.js';
import { ProductService } from '../../application/ProductService.js';
import { productSchema, productUpdateSchema } from './product.schema.js';

@injectable()
export class ProductController {
  constructor(@inject(TYPES.ProductService) private readonly products: ProductService) {}

  list = async (_req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.products.list() });
  };

  create = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = productSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    const product = await this.products.create(parsed.data, {
      admin: req.adminIdentity,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    });
    res.status(201).json(product);
  };

  update = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = productUpdateSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.json(await this.products.update(String(req.params.productCode), parsed.data, {
      admin: req.adminIdentity,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent']
    }));
  };
}
