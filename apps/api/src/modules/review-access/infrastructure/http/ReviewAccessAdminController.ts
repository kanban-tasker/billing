import { inject, injectable } from 'inversify';
import type { Response } from 'express';
import { TYPES } from '../../../../di/types.js';
import { badRequest } from '../../../../http/errors.js';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';
import { ReviewAccessAdminService } from '../../application/ReviewAccessAdminService.js';
import {
  createPlanAccessGrantSchema,
  createTestPurchaseAuthorizationSchema,
  resolveReviewAccountSchema,
  revokeReviewAccessSchema
} from './reviewAccess.schema.js';

@injectable()
export class ReviewAccessAdminController {
  constructor(@inject(TYPES.ReviewAccessAdminService) private readonly reviewAccess: ReviewAccessAdminService) {}

  resolveAccount = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = resolveReviewAccountSchema.safeParse(req.query);
    if (!parsed.success) badRequest(parsed.error.message);
    res.json(await this.reviewAccess.resolveAccount(
      String(req.params.productCode),
      parsed.data.externalAccountId,
      parsed.data.createIfMissing
    ));
  };

  inspect = async (req: AdminRequest, res: Response): Promise<void> => {
    const externalAccountId = requiredQuery(req.query.externalAccountId);
    res.json(await this.reviewAccess.inspect(String(req.params.productCode), externalAccountId));
  };

  listGrants = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.reviewAccess.listPlanAccessGrants(String(req.params.productCode), optionalNumber(req.query.billingAccountId)) });
  };

  createGrant = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = createPlanAccessGrantSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.status(201).json(await this.reviewAccess.createPlanAccessGrant({
      productCode: String(req.params.productCode),
      ...parsed.data
    }, auditContext(req)));
  };

  revokeGrant = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = revokeReviewAccessSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.json(await this.reviewAccess.revokePlanAccessGrantForProduct(String(req.params.productCode), {
      id: Number(req.params.id),
      ...parsed.data
    }, auditContext(req)));
  };

  listAuthorizations = async (req: AdminRequest, res: Response): Promise<void> => {
    res.json({ items: await this.reviewAccess.listTestPurchaseAuthorizations(String(req.params.productCode), optionalNumber(req.query.billingAccountId)) });
  };

  createAuthorization = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = createTestPurchaseAuthorizationSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.status(201).json(await this.reviewAccess.createTestPurchaseAuthorization({
      productCode: String(req.params.productCode),
      ...parsed.data
    }, auditContext(req)));
  };

  revokeAuthorization = async (req: AdminRequest, res: Response): Promise<void> => {
    const parsed = revokeReviewAccessSchema.safeParse(req.body);
    if (!parsed.success) badRequest(parsed.error.message);
    res.json(await this.reviewAccess.revokeTestPurchaseAuthorization(String(req.params.productCode), {
      id: Number(req.params.id),
      ...parsed.data
    }, auditContext(req)));
  };
}

function auditContext(req: AdminRequest) {
  return { admin: req.adminIdentity, ipAddress: req.ip, userAgent: req.headers['user-agent'] };
}

function requiredQuery(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) badRequest('externalAccountId is required.');
  return value.trim();
}

function optionalNumber(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) badRequest('billingAccountId must be a positive integer.');
  return parsed;
}
