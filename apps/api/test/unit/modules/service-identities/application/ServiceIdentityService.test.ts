import { expect } from 'chai';
import sinon from 'sinon';
import { ServiceIdentityService } from '../../../../../src/modules/service-identities/application/ServiceIdentityService.js';

const admin = { subject: 'admin-1', email: null, roles: [] };

describe('ServiceIdentityService', () => {
  describe('list', () => {
    it('delegates to the identity repository', async () => {
      const identities = { list: sinon.stub().resolves([{ productCode: 'example_notes' }]) };
      const service = new ServiceIdentityService(identities as any, {} as any);

      const result = await service.list();

      expect(result).to.deep.equal([{ productCode: 'example_notes' }]);
      expect(identities.list.calledOnce).to.equal(true);
    });
  });

  describe('create', () => {
    it('creates an identity and records an audit log', async () => {
      const identity = { id: '1', productCode: 'example_notes', subject: 'client-1' };
      const identities = { create: sinon.stub().resolves(identity) };
      const auditLogs = { record: sinon.stub().resolves(undefined) };
      const service = new ServiceIdentityService(identities as any, auditLogs as any);

      const result = await service.create({ productCode: 'example_notes', subject: 'client-1' } as any, { admin });

      expect(result).to.equal(identity);
      expect(auditLogs.record.calledOnceWith(sinon.match({
        action: 'service_identity.create',
        resourceId: '1',
        after: identity
      }))).to.equal(true);
    });
  });

  describe('update', () => {
    it('loads before state, updates, and records an audit log', async () => {
      const before = { id: '1', subject: 'client-1' };
      const after = { id: '1', subject: 'client-2' };
      const identities = {
        findById: sinon.stub().resolves(before),
        update: sinon.stub().resolves(after)
      };
      const auditLogs = { record: sinon.stub().resolves(undefined) };
      const service = new ServiceIdentityService(identities as any, auditLogs as any);

      const result = await service.update('1', { subject: 'client-2' } as any, { admin });

      expect(result).to.equal(after);
      expect(auditLogs.record.calledOnceWith(sinon.match({
        action: 'service_identity.update',
        before,
        after
      }))).to.equal(true);
    });
  });
});
