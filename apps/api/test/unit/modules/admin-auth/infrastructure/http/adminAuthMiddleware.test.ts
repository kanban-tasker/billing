import { expect } from 'chai';
import { errors } from 'jose';
import { HttpError } from '../../../../../../src/http/errors.js';
import {
  AdminRoles,
  isAdminRoleAllowed,
  normalizeAdminAuthenticationError
} from '../../../../../../src/modules/admin-auth/infrastructure/http/adminAuthMiddleware.js';

describe('adminAuthMiddleware', () => {
  describe('isAdminRoleAllowed', () => {
    it('allows Billing.Admin as the primary full-access role', () => {
      expect(isAdminRoleAllowed([AdminRoles.admin], [AdminRoles.catalogManager])).to.equal(true);
    });

    it('allows explicitly permitted granular roles', () => {
      expect(isAdminRoleAllowed([AdminRoles.catalogManager], [AdminRoles.catalogManager])).to.equal(true);
    });

    it('rejects missing or unrelated admin roles', () => {
      expect(isAdminRoleAllowed([AdminRoles.providerManager], [AdminRoles.catalogManager])).to.equal(false);
      expect(isAdminRoleAllowed([], [AdminRoles.catalogManager])).to.equal(false);
    });
  });

  describe('normalizeAdminAuthenticationError', () => {
    it('maps an expired Entra JWT to an HTTP 401 response', () => {
      const expired = new errors.JWTExpired('JWT expired', { exp: 0 }, 'exp', 'check_failed');

      const result = normalizeAdminAuthenticationError(expired);

      expect(result).to.be.instanceOf(HttpError);
      expect(result).to.include({
        status: 401,
        title: 'Unauthorized',
        detail: 'The Billing administrator token has expired.'
      });
    });

    it('maps rejected Entra JWTs to an HTTP 401 response', () => {
      const rejectedTokens = [
        new errors.JWTClaimValidationFailed('unexpected audience', {}, 'aud', 'check_failed'),
        new errors.JWTInvalid('invalid JWT'),
        new errors.JWSInvalid('invalid compact JWS'),
        new errors.JWSSignatureVerificationFailed(),
        new errors.JOSEAlgNotAllowed('algorithm not allowed'),
        new errors.JOSENotSupported('algorithm not supported'),
        new errors.JWKSNoMatchingKey()
      ];

      for (const rejectedToken of rejectedTokens) {
        const result = normalizeAdminAuthenticationError(rejectedToken);

        expect(result).to.be.instanceOf(HttpError);
        expect(result).to.include({
          status: 401,
          title: 'Unauthorized',
          detail: 'The Billing administrator token is invalid.'
        });
      }
    });

    it('preserves JWKS infrastructure failures for the normal error handler', () => {
      const failures = [
        new errors.JWKSTimeout(),
        new errors.JWKSInvalid('invalid JWKS response'),
        new Error('JWKS transport failed')
      ];

      for (const failure of failures) {
        expect(normalizeAdminAuthenticationError(failure)).to.equal(failure);
      }
    });
  });
});
