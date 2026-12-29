import { expect } from 'chai';
import sinon from 'sinon';
import { BillingSchedulerService } from '../../../../../src/modules/scheduler/application/BillingSchedulerService.js';
import type { ScheduleRepository } from '../../../../../src/modules/scheduler/domain/ScheduleRepository.js';
import type { LoggerService } from '../../../../../src/logging/LoggerService.js';

describe('BillingSchedulerService', () => {
  describe('start', () => {
    it('adds a durable cleanup occurrence only for the selected PostgreSQL limiter', async () => {
      const repository: ScheduleRepository = { configure: sinon.stub().resolves(), enqueueDue: sinon.stub().resolves(0) };
      const service = new BillingSchedulerService(repository, logger());
      try {
        await service.start({ rateLimitCleanup: true });
        const definitions = (repository.configure as sinon.SinonStub).firstCall.args[0];
        expect(definitions.find((definition: { name: string }) => definition.name === 'rate-limit-cleanup'))
          .to.include({ jobType: 'rate-limits.cleanup', enabled: true, intervalMs: 60000 });
      } finally {
        await service.drain();
      }
    });
    it('registers definitions and polls without making provider calls', async () => {
      const clock = sinon.useFakeTimers();
      const repository: ScheduleRepository = {
        configure: sinon.stub().resolves(),
        enqueueDue: sinon.stub().resolves(1)
      };
      const service = new BillingSchedulerService(repository, logger());

      try {
        await service.start({ reconciliation: { enabled: true, intervalMinutes: 1 } });
        expect((repository.configure as sinon.SinonStub).calledOnce).to.equal(true);
        await clock.tickAsync(1000);
        expect((repository.enqueueDue as sinon.SinonStub).calledOnce).to.equal(true);
        await service.drain();
        await clock.tickAsync(2000);
        expect((repository.enqueueDue as sinon.SinonStub).calledOnce).to.equal(true);
      } finally {
        service.stop();
        clock.restore();
      }
    });

    it('refuses to start when persisted configuration differs', async () => {
      const repository: ScheduleRepository = {
        configure: sinon.stub().rejects(new Error('different revision')),
        enqueueDue: sinon.stub().resolves(0)
      };
      const service = new BillingSchedulerService(repository, logger());
      const [result] = await Promise.allSettled([service.start()]);
      expect(result?.status).to.equal('rejected');
      expect((repository.enqueueDue as sinon.SinonStub).called).to.equal(false);
    });
  });
});

function logger(): LoggerService {
  return { debug: sinon.stub(), info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
}
