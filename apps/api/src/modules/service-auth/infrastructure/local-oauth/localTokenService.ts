import { SignJWT, jwtVerify } from 'jose';
import { configService } from '../../../../config.js';
import type { ServiceIdentity } from '../../domain/AuthTypes.js';

const secret = new TextEncoder().encode(configService.getString('auth.local.tokenSecret'));

export function isLocalServiceAuthEnabled(): boolean {
  return configService.getStringArray('auth.providers').includes('local');
}

export async function issueLocalServiceToken(identity: ServiceIdentity) {
  const scope = identity.scopes.join(' ');
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresIn = configService.getNumber('auth.local.tokenTtlSeconds');
  const token = await new SignJWT({
    client_id: identity.clientId,
    product_code: identity.productCode,
    scope
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(configService.getString('auth.local.issuer'))
    .setAudience(configService.getString('auth.local.audience'))
    .setSubject(`svc_${identity.clientId}`)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + expiresIn)
    .sign(secret);
  return { token, expiresIn };
}

export async function verifyLocalServiceToken(token: string): Promise<ServiceIdentity> {
  const result = await jwtVerify(token, secret, {
    issuer: configService.getString('auth.local.issuer'),
    audience: configService.getString('auth.local.audience')
  });

  const clientId = String(result.payload.client_id ?? '');
  const productCode = String(result.payload.product_code ?? '');
  const scopes = String(result.payload.scope ?? '').split(' ').filter(Boolean);

  if (!clientId || !productCode) {
    throw new Error('Local billing token is missing required claims.');
  }

  return {
    issuer: 'local',
    clientId,
    productCode,
    scopes
  };
}
