import bcrypt from 'bcryptjs';
import { inject, injectable } from 'inversify';
import { TYPES } from '../../../di/types.js';
import { unauthorized } from '../../../http/errors.js';
import type { MetricsService } from '../../../metrics/MetricsService.js';
import type { ServiceClientRepository } from '../../service-clients/domain/ServiceClientRepository.js';
import { isLocalServiceAuthEnabled, issueLocalServiceToken } from '../infrastructure/local-oauth/localTokenService.js';
import type { OAuthTokenRequest } from './OAuthDtos.js';
import { parseJson } from '../../../db/knex.js';

@injectable()
export class OAuthService {
  constructor(
    @inject(TYPES.ServiceClientRepository) private readonly clients: ServiceClientRepository,
    @inject(TYPES.MetricsService) private readonly metrics: MetricsService
  ) {}

  async issueToken(input: OAuthTokenRequest) {
    if (!isLocalServiceAuthEnabled()) {
      this.metrics.recordOAuthFailure({ reason: 'provider_disabled' });
      unauthorized('Invalid service client credentials.');
    }
    const client = await this.clients.findRowByClientId(input.client_id);
    if (!client) {
      this.metrics.recordOAuthFailure({ reason: 'unknown_client' });
      unauthorized('Invalid service client credentials.');
    }
    const valid = await bcrypt.compare(input.client_secret, String(client.client_secret_hash));
    if (!valid) {
      this.metrics.recordOAuthFailure({ reason: 'invalid_secret' });
      unauthorized('Invalid service client credentials.');
    }
    const requestedScopes = input.scope.split(' ').filter(Boolean);
    const allowedScopes = parseJson<string[]>(client.allowed_scopes_json, []);
    const grantedScopes = requestedScopes.filter((scope) => allowedScopes.includes(scope));
    if (grantedScopes.length !== requestedScopes.length) {
      this.metrics.recordOAuthFailure({ reason: 'invalid_scope' });
      unauthorized('Requested scope is not allowed for this service client.');
    }
    const { token, expiresIn } = await issueLocalServiceToken({
      issuer: 'local',
      clientId: String(client.client_id),
      productCode: String(client.product_code),
      scopes: grantedScopes
    });
    this.metrics.recordOAuthTokenIssued({ issuer: 'local', productCode: String(client.product_code) });
    return { access_token: token, token_type: 'Bearer', expires_in: expiresIn, scope: grantedScopes.join(' ') };
  }
}
