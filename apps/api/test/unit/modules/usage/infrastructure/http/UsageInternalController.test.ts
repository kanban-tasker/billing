import { expect } from 'chai';
import { createRequest, createResponse } from 'node-mocks-http';
import { HttpError } from '../../../../../../src/http/errors.js';
import { UsageSummaryTransitionError } from '../../../../../../src/modules/usage/domain/UsageSummaryTransitionError.js';
import { UsageInternalController } from '../../../../../../src/modules/usage/infrastructure/http/UsageInternalController.js';

describe('UsageInternalController', () => {
  it('maps a non-converged usage snapshot to a retryable service response', async () => {
    const usage = {
      summary: async () => { throw new UsageSummaryTransitionError(); }
    };
    const controller = new UsageInternalController(usage as never);
    const req = createRequest({
      params: { accountId: 'test-account' },
      query: { meterCode: 'ai_credits' }
    }) as never;
    Object.assign(req, { serviceIdentity: { productCode: 'example_notes' } });
    const res = createResponse();

    let thrown: unknown;
    try {
      await controller.summary(req, res);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).to.be.instanceOf(HttpError);
    expect((thrown as HttpError).status).to.equal(503);
    expect((thrown as HttpError).code).to.equal('usage_summary_transition');
  });
});
