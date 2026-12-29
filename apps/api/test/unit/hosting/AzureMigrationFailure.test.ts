import { expect } from 'chai';
import sinon from 'sinon';
import { AzureMigrationFailure, type AzureMigrationStage } from '../../../src/hosting/AzureMigrationFailure.js';
import { AzureMigrationSecret } from '../../../src/hosting/AzureMigrationSecret.js';

describe('AzureMigrationFailure', () => {
  describe('logging', () => {
    it('suppresses raw Knex diagnostics instead of exposing driver SQL or credentials', () => {
      const output = sinon.stub(console, 'log');
      const errors = sinon.stub(console, 'error');

      try {
        for (const write of Object.values(AzureMigrationFailure.logging())) write('private query/password');

        expect(output.called).to.equal(false);
        expect(errors.called).to.equal(false);
      } finally {
        output.restore();
        errors.restore();
      }
    });
  });

  describe('metadata', () => {
    it('preserves the bounded deployment stage and PostgreSQL SQLSTATE only', () => {
      const stages: AzureMigrationStage[] = ['validate-configuration', 'read-credential',
        'load-database-configuration', 'database-preflight', 'apply-migrations', 'close-database'];

      for (const stage of stages) {
        expect(AzureMigrationFailure.metadata(stage, { code: '42501', query: 'private SQL',
          detail: 'private detail', message: 'private password', parameters: ['private token'] }))
          .to.deep.equal({ stage, sqlState: '42501' });
      }
    });

    it('omits unknown codes, malformed SQLSTATEs and untrusted error values', () => {
      for (const code of ['UNKNOWN_TRANSPORT', '42501\nprivate', '42501-private', 'abcde', 42501, null, {}]) {
        expect(AzureMigrationFailure.metadata('apply-migrations', { code }))
          .to.deep.equal({ stage: 'apply-migrations' });
      }

      for (const error of [undefined, null, 'private credential', new Error('private connection string')]) {
        expect(JSON.stringify(AzureMigrationFailure.metadata('read-credential', error)))
          .to.equal('{"stage":"read-credential"}');
      }
    });

    it('classifies fixed database transport families without messages, endpoints or nested causes', () => {
      const cases = { ENOTFOUND: 'dns', EAI_AGAIN: 'dns', ECONNREFUSED: 'connection-refused',
        ECONNRESET: 'connection-reset', EPIPE: 'connection-reset', ETIMEDOUT: 'network-timeout',
        ENETUNREACH: 'network-timeout', EHOSTUNREACH: 'network-timeout', CERT_HAS_EXPIRED: 'tls',
        UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'tls', SELF_SIGNED_CERT_IN_CHAIN: 'tls', ERR_TLS_CERT_ALTNAME_INVALID: 'tls' };
      for (const [code, reason] of Object.entries(cases)) {
        for (const stage of ['database-preflight', 'apply-migrations'] as const) {
          expect(AzureMigrationFailure.metadata(stage, { code, message: 'private secret', host: 'private host' }))
            .to.deep.equal({ stage, databaseFailureReason: reason });
        }
        expect(AzureMigrationFailure.metadata('read-credential', { code })).to.deep.equal({ stage: 'read-credential' });
      }
      expect(AzureMigrationFailure.metadata('database-preflight', { name: 'KnexTimeoutError', message: 'private SQL' }))
        .to.deep.equal({ stage: 'database-preflight', databaseFailureReason: 'acquisition-timeout' });
      expect(AzureMigrationFailure.metadata('apply-migrations', { cause: { code: 'ECONNRESET' } }))
        .to.deep.equal({ stage: 'apply-migrations' });
      const getter = sinon.stub().throws(new Error('private getter'));
      expect(AzureMigrationFailure.metadata('database-preflight', Object.defineProperty({}, 'name', { get: getter })))
        .to.deep.equal({ stage: 'database-preflight' });
      expect(getter.called).to.equal(false);
    });

    it('does not invoke private error getters or leak a failing descriptor inspection', () => {
      const getter = sinon.stub().throws(new Error('private SDK failure'));
      const error = Object.defineProperty({}, 'code', { get: getter });
      const proxy = new Proxy({}, { getOwnPropertyDescriptor: () => { throw new Error('private driver failure'); } });

      expect(AzureMigrationFailure.metadata('read-credential', error)).to.deep.equal({ stage: 'read-credential' });
      expect(getter.called).to.equal(false);
      expect(AzureMigrationFailure.metadata('apply-migrations', proxy)).to.deep.equal({ stage: 'apply-migrations' });
    });

    it('accepts only an adapter-branded credential reason and only for the credential stage', async () => {
      const reader = new AzureMigrationSecret({ getToken: sinon.stub().resolves({ token: 'fixture-token' }) },
        sinon.stub().resolves(new Response('private-vault-body', { status: 403 })) as typeof fetch);
      const [result] = await Promise.allSettled([reader.read('https://fixture.vault.azure.net/secrets/migrator')]);
      expect(result?.status).to.equal('rejected');

      if (result?.status === 'rejected') {
        const error: unknown = result.reason;
        expect(AzureMigrationFailure.metadata('read-credential', error))
          .to.deep.equal({ stage: 'read-credential', credentialFailureReason: 'vault-forbidden' });

        for (const stage of ['validate-configuration', 'load-database-configuration', 'apply-migrations'] as const) {
          expect(AzureMigrationFailure.metadata(stage, error)).to.deep.equal({ stage });
        }
      }

      const getter = sinon.stub().throws(new Error('private-getter'));
      for (const error of [{ credentialFailureReason: 'vault-forbidden' },
        Object.defineProperty({}, 'credentialFailureReason', { get: getter }),
        new Proxy({}, { get: getter, getOwnPropertyDescriptor: getter })]) {
        expect(AzureMigrationFailure.metadata('read-credential', error)).to.deep.equal({ stage: 'read-credential' });
      }

      // The existing code descriptor probe is still permitted; arbitrary reason getters are not.
      expect(getter.getCalls().filter(call => call.args[1] === 'credentialFailureReason')).to.have.length(0);
    });
  });
});
