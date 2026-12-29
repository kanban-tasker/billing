import type { ConfigService } from '@gaia-framework/config';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { injectable, unmanaged } from 'inversify';
import { configService } from '../../../../config.js';
import { unauthorized } from '../../../../http/errors.js';
import type { GooglePlayRtdnAuthenticator } from '../../domain/GooglePlayRtdnAuthenticator.js';

const GOOGLE_JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));

@injectable()
export class GoogleOidcRtdnAuthenticator implements GooglePlayRtdnAuthenticator {
  constructor(
    @unmanaged() private readonly config: ConfigService = configService,
    @unmanaged() private readonly verifyToken: OidcTokenVerifier = verifyGoogleToken
  ) {}

  async verify(authorizationHeader: string | undefined): Promise<void> {
    const token = bearerToken(authorizationHeader);
    try {
      const payload = await this.verifyToken(token, this.config.getString('googlePlay.pubSubAudience'));
      if (payload.email_verified !== true) unauthorized('Google Pub/Sub identity email is not verified.');
      if (payload.email !== this.config.getString('googlePlay.pubSubServiceAccountEmail')) {
        unauthorized('Google Pub/Sub identity is not authorized for this endpoint.');
      }
    } catch (error) {
      if (isUnauthorizedError(error)) throw error;
      unauthorized('Google Pub/Sub OIDC token is invalid.');
    }
  }
}

type OidcTokenVerifier = (token: string, audience: string) => Promise<JWTPayload>;

async function verifyGoogleToken(token: string, audience: string): Promise<JWTPayload> {
  const { payload } = await jwtVerify(token, GOOGLE_JWKS, {
    issuer: ['https://accounts.google.com', 'accounts.google.com'],
    audience
  });
  return payload;
}

function bearerToken(value: string | undefined): string {
  if (!value?.startsWith('Bearer ')) unauthorized('Google Pub/Sub bearer token is required.');
  const token = value.slice('Bearer '.length).trim();
  if (!token) unauthorized('Google Pub/Sub bearer token is required.');
  return token;
}

function isUnauthorizedError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'status' in error && error.status === 401);
}
