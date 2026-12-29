import { createRemoteJWKSet, errors, jwtVerify } from 'jose';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { configService } from '../../../../config.js';
import { HttpError, forbidden, unauthorized } from '../../../../http/errors.js';
import type { AdminRequest } from '../../../service-auth/infrastructure/http/AuthenticatedRequests.js';

let adminJwks: ReturnType<typeof createRemoteJWKSet> | undefined;

export const AdminRoles = {
  admin: 'Billing.Admin',
  catalogManager: 'Billing.CatalogManager',
  providerManager: 'Billing.ProviderManager'
} as const;

async function verifyAdmin(req: AdminRequest) {
  if (configService.getString('admin.authMode') === 'local-dev' && configService.getString('nodeEnv') !== 'production') {
    const token = req.headers['x-billing-admin'];
    if (token !== configService.getString('admin.devToken')) unauthorized('Invalid local admin token.');
    return {
      subject: 'local-dev-admin',
      email: 'local-dev@billing.local',
      roles: Object.values(AdminRoles)
    };
  }

  const entraTenantId = configService.getOptionalString('entra.tenantId');
  if (!configService.getBoolean('entra.enabled') || !entraTenantId) unauthorized('Admin Entra auth is not configured.');

  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) unauthorized();
  const token = header.slice('Bearer '.length);
  adminJwks ??= createRemoteJWKSet(
    new URL(`https://login.microsoftonline.com/${entraTenantId}/discovery/v2.0/keys`)
  );

  const result = await jwtVerify(token, adminJwks, {
    issuer: [
      `https://login.microsoftonline.com/${entraTenantId}/v2.0`,
      `https://sts.windows.net/${entraTenantId}/`
    ],
    audience: configService.getString('entra.audience')
  });

  const payload = result.payload as Record<string, unknown>;
  return {
    subject: String(payload.oid ?? payload.appid ?? payload.azp ?? payload.sub ?? ''),
    email: typeof payload.preferred_username === 'string' ? payload.preferred_username : null,
    roles: Array.isArray(payload.roles) ? payload.roles.map(String) : []
  };
}

export function requireAdminRole(...allowedRoles: string[]): RequestHandler {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const identity = await verifyAdmin(req as AdminRequest);
      if (!isAdminRoleAllowed(identity.roles, allowedRoles)) forbidden('Your admin role does not allow this billing operation.');
      (req as AdminRequest).adminIdentity = identity;
      next();
    } catch (error) {
      next(normalizeAdminAuthenticationError(error));
    }
  };
}

export function normalizeAdminAuthenticationError(error: unknown): unknown {
  if (error instanceof errors.JWTExpired) {
    return new HttpError(401, 'Unauthorized', 'The Billing administrator token has expired.');
  }
  if (
    error instanceof errors.JWTClaimValidationFailed ||
    error instanceof errors.JWTInvalid ||
    error instanceof errors.JWSInvalid ||
    error instanceof errors.JWSSignatureVerificationFailed ||
    error instanceof errors.JOSEAlgNotAllowed ||
    error instanceof errors.JOSENotSupported ||
    error instanceof errors.JWKSNoMatchingKey
  ) {
    return new HttpError(401, 'Unauthorized', 'The Billing administrator token is invalid.');
  }
  return error;
}

export function isAdminRoleAllowed(identityRoles: string[], allowedRoles: string[]): boolean {
  return (
    identityRoles.includes(AdminRoles.admin) ||
    allowedRoles.some((role) => identityRoles.includes(role))
  );
}
