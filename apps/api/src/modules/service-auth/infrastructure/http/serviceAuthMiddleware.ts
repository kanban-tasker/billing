import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { configService } from '../../../../config.js';
import { db, parseJson } from '../../../../db/knex.js';
import { HttpError, forbidden, unauthorized } from '../../../../http/errors.js';
import { stageTimingDiagnostics } from '../../../../telemetry/StageTimingDiagnostics.js';
import { verifyLocalServiceToken } from '../local-oauth/localTokenService.js';
import type { ServiceIdentity } from '../../domain/AuthTypes.js';
import type { ServiceRequest } from './AuthenticatedRequests.js';

import { createAuthenticatedLimiter } from '../../../../http/rateLimits.js';
import { UsageDao } from '../../../usage/infrastructure/persistence/UsageDao.js';
import { CheckoutSessionDao } from '../../../checkout/infrastructure/persistence/CheckoutSessionDao.js';
const authenticatedLimits = createAuthenticatedLimiter({
  service: configService.getNumber('rateLimits.service'),
  account: configService.getNumber('rateLimits.account'),
  catalog: configService.getNumber('rateLimits.catalog')
}, async (product, reservation) => reservation.startsWith('disabled:') ? undefined : new UsageDao(db).reservationAccount(product, reservation),
async (product, provider, session) => new CheckoutSessionDao(db).checkoutAccount(product, provider, session));

let entraJwks: ReturnType<typeof createRemoteJWKSet> | undefined;

function bearer(req: ServiceRequest): string {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) unauthorized();
  return header.slice('Bearer '.length);
}

async function verifyEntraServiceToken(token: string): Promise<ServiceIdentity> {
  const entraTenantId = configService.getOptionalString('entra.tenantId');
  if (!configService.getBoolean('entra.enabled') || !entraTenantId) {
    throw new Error('Entra service auth is disabled.');
  }

  entraJwks ??= createRemoteJWKSet(
    new URL(`https://login.microsoftonline.com/${entraTenantId}/discovery/v2.0/keys`)
  );

  const result = await jwtVerify(token, entraJwks, {
    issuer: [
      `https://login.microsoftonline.com/${entraTenantId}/v2.0`,
      `https://sts.windows.net/${entraTenantId}/`
    ],
    audience: configService.getString('entra.audience')
  });

  const payload = result.payload as Record<string, unknown>;
  const clientId = String(payload.appid ?? payload.azp ?? payload.client_id ?? '');
  const tokenScopes = [
    ...String(payload.scope ?? '').split(' ').filter(Boolean),
    ...(Array.isArray(payload.roles) ? payload.roles.map(String) : [])
  ];

  const identityRow = await db('billing_service_identities')
    .where({ issuer: 'entra', external_client_id: clientId, enabled: true })
    .first();

  if (!identityRow) {
    throw new Error('Unknown Entra service identity.');
  }

  const allowedScopes = parseJson<string[]>(identityRow.allowed_scopes_json, []);
  const scopes = tokenScopes.filter((scope) => allowedScopes.includes(scope));

  return {
    issuer: 'entra',
    clientId,
    productCode: identityRow.product_code,
    scopes
  };
}

async function verifyServiceToken(token: string): Promise<ServiceIdentity> {
  const providers = configService.getStringArray('auth.providers');
  if (!providers.includes('local')) {
    if (!providers.includes('entra')) unauthorized();
    return verifyEntraServiceToken(token);
  }

  try {
    const local = await verifyLocalServiceToken(token);
    const client = await stageTimingDiagnostics.measure('service-client', () => db('billing_service_clients')
      .where({ client_id: local.clientId, enabled: true })
      .first());

    if (!client) throw new Error('Unknown local service client.');

    const allowedScopes = parseJson<string[]>(client.allowed_scopes_json, []);
    return {
      ...local,
      productCode: client.product_code,
      scopes: local.scopes.filter((scope) => allowedScopes.includes(scope))
    };
  } catch (localError) {
    if (!providers.includes('entra')) {
      throw localError;
    }
    return verifyEntraServiceToken(token);
  }
}

export function requireServiceScope(requiredScope: string): RequestHandler {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const identity = await stageTimingDiagnostics.measure('service-auth', () => verifyServiceToken(bearer(req as ServiceRequest)));
      if (!identity.scopes.includes(requiredScope)) {
        forbidden(`Missing required billing scope: ${requiredScope}`, 'billing_service_scope_missing');
      }
      // This optional assertion can only narrow access. The authenticated service mapping owns the product.
      const expected = req.headers['x-billing-expected-product'];
      if (expected !== undefined && (
        typeof expected !== 'string' || !expected || expected.includes(',') ||
        expected !== identity.productCode || req.headersDistinct['x-billing-expected-product']?.length !== 1
      )) {
        forbidden('The billing service product does not match the expected product.', 'billing_service_product_mismatch');
      }
      (req as ServiceRequest).serviceIdentity = identity;
      await authenticatedLimits(req, _res, next);
    } catch (error) {
      if (error instanceof HttpError) {
        next(error);
      } else {
        next(error instanceof Error ? new HttpError(401, 'Unauthorized', error.message) : error);
      }
    }
  };
}
