import { expect } from 'chai';
import sinon from 'sinon';
import { ServiceClientService } from '../../../../../src/modules/service-clients/application/ServiceClientService.js';

const admin = { subject: 'admin-1', email: null, roles: [] };

describe('ServiceClientService', () => {
  describe('list', () => {
    it('delegates to the service-client repository', async () => {
      const clients = { list: sinon.stub().resolves([{ clientId: 'notesx_backend' }]) };
      const service = new ServiceClientService(clients as any, {} as any);

      const result = await service.list();

      expect(result).to.deep.equal([{ clientId: 'notesx_backend' }]);
      expect(clients.list.calledOnce).to.equal(true);
    });
  });

  describe('create', () => {
    it('generates a client secret, stores only its hash, and redacts audit output', async () => {
      const dto = { id: '1', clientId: 'notesx_backend' };
      const row = { id: '1', client_id: 'notesx_backend', client_secret_hash: 'hash' };
      const clients = { create: sinon.stub().resolves({ dto, row }) };
      const auditLogs = { record: sinon.stub().resolves(undefined) };
      const service = new ServiceClientService(clients as any, auditLogs as any);

      const result = await service.create({ clientId: 'notesx_backend', productCode: 'example_notes', scopes: ['billing.checkout.create'] } as any, { admin });

      expect(result.client).to.equal(dto);
      expect(result.clientSecret).to.match(/^bill_/);
      expect(clients.create.firstCall.args[1]).to.be.a('string').and.not.equal(result.clientSecret);
      expect(auditLogs.record.calledOnceWith(sinon.match({
        action: 'service_client.create',
        after: sinon.match({ client_secret_hash: '[redacted]' })
      }))).to.equal(true);
    });
  });

  describe('rotateSecret', () => {
    it('rotates the stored secret hash and redacts audit output', async () => {
      const before = { id: '1', clientId: 'notesx_backend' };
      const dto = { id: '1', clientId: 'notesx_backend' };
      const row = { id: '1', client_id: 'notesx_backend', client_secret_hash: 'new-hash' };
      const clients = {
        findById: sinon.stub().resolves(before),
        rotateSecret: sinon.stub().resolves({ dto, row })
      };
      const auditLogs = { record: sinon.stub().resolves(undefined) };
      const service = new ServiceClientService(clients as any, auditLogs as any);

      const result = await service.rotateSecret('1', { admin });

      expect(result.client).to.equal(dto);
      expect(result.clientSecret).to.match(/^bill_/);
      expect(auditLogs.record.calledOnceWith(sinon.match({
        action: 'service_client.rotate_secret',
        before,
        after: sinon.match({ client_secret_hash: '[redacted]' })
      }))).to.equal(true);
    });
  });

  describe('update', () => {
    it('updates metadata and redacts audit output', async () => {
      const before = { id: '1', clientId: 'notesx_backend' };
      const dto = { id: '1', clientId: 'notesx_backend', enabled: false };
      const row = { id: '1', client_id: 'notesx_backend', client_secret_hash: 'hash', enabled: false };
      const clients = {
        findById: sinon.stub().resolves(before),
        update: sinon.stub().resolves({ dto, row })
      };
      const auditLogs = { record: sinon.stub().resolves(undefined) };
      const service = new ServiceClientService(clients as any, auditLogs as any);

      const result = await service.update('1', { enabled: false } as any, { admin });

      expect(result).to.equal(dto);
      expect(auditLogs.record.calledOnceWith(sinon.match({
        action: 'service_client.update',
        before,
        after: sinon.match({ client_secret_hash: '[redacted]' })
      }))).to.equal(true);
    });
  });
});
