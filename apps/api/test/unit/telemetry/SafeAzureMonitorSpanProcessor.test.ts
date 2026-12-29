import { expect } from 'chai';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { sanitizeSpan } from '../../../src/telemetry/SafeAzureMonitorSpanProcessor.js';

describe('SafeAzureMonitorSpanProcessor', () => {
  describe('sanitizeSpan', () => {
    it('retains only allowlisted span, event, and link fields', () => {
      const span = {
        attributes: {
          'http.route': '/internal/billing-status/:accountId',
          'http.request.method': 'GET',
          'http.response.status_code': 503,
          'http.request.header.authorization': 'Bearer secret-token',
          'url.full': 'https://billing.example.test/path?token=secret-token',
          'url.path': '/accounts/sensitive-account-id',
          'url.query': 'token=secret-token',
          'client.address': '203.0.113.42',
          'user_agent.original': 'sensitive-user-agent',
          'db.statement': 'select * from users where email = user@example.test',
          'db.user': 'private-runtime-role',
          'db.user.name': 'private-runtime-role'
        },
        status: {
          code: 2,
          message: 'provider failed with secret-token'
        },
        events: [{
          name: 'exception',
          time: [0, 0],
          attributes: {
            'exception.type': 'Error',
            'exception.message': 'secret-token',
            'exception.stacktrace': 'user@example.test',
            'provider.payload': 'signed-provider-payload'
          }
        }],
        links: [{
          context: {},
          attributes: {
            'account.id': 'sensitive-account-id'
          }
        }]
      } as unknown as ReadableSpan;

      sanitizeSpan(span);

      expect(span.attributes).to.deep.equal({
        'http.route': '/internal/billing-status/:accountId',
        'http.request.method': 'GET',
        'http.response.status_code': 503
      });
      expect(span.events[0]?.attributes).to.deep.equal({
        'exception.type': 'Error'
      });
      expect(span.status).to.deep.equal({ code: 2 });
      expect(span.links[0]?.attributes).to.deep.equal({});
    });
  });
});
