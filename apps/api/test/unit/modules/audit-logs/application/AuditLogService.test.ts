import { expect } from 'chai';
import sinon from 'sinon';
import { AuditLogService } from '../../../../../src/modules/audit-logs/application/AuditLogService.js';

describe('AuditLogService', () => {
  describe('listRecent', () => {
    it('delegates to the audit log repository', async () => {
      const auditLogs = { listRecent: sinon.stub().resolves([{ action: 'plan.create' }]) };
      const service = new AuditLogService(auditLogs as any);

      const result = await service.listRecent();

      expect(result).to.deep.equal([{ action: 'plan.create' }]);
      expect(auditLogs.listRecent.calledOnce).to.equal(true);
    });
  });
});
