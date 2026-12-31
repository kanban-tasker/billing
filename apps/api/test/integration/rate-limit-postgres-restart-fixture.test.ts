import { expect } from 'chai';
import sinon from 'sinon';
import { disposableRestartServer } from './fixtures/rate-limit-postgres-restart.js';
import type { RestartServerDependencies } from './fixtures/rate-limit-postgres-restart.js';

describe('Disposable PostgreSQL restart fixture', () => {
  function dependencies() {
    return {
      docker: sinon.stub<string[], Promise<void>>().resolves(),
      loopbackPort: sinon.stub<[], Promise<number>>().resolves(65430),
      waitForServer: sinon.stub<[string], Promise<void>>().resolves()
    } satisfies RestartServerDependencies;
  }

  it('creates before starting and removes only its owned container once', async () => {
    const operations = dependencies();
    const server = await disposableRestartServer(operations);
    const name = operations.docker.firstCall.args[2];

    expect(name).to.match(/^billing-limiter-restart-[a-f0-9-]+$/);
    expect(operations.docker.firstCall.args[0]).to.equal('create');
    expect(operations.docker.secondCall.args).to.deep.equal(['start', name]);

    await server.restart();
    await server.cleanup();
    await server.cleanup();

    expect(operations.docker.thirdCall.args).to.deep.equal(['restart', name]);
    expect(operations.docker.lastCall.args).to.deep.equal(['rm', '-f', '-v', name]);
    expect(operations.docker.callCount).to.equal(4);
    expect(operations.waitForServer.callCount).to.equal(2);
  });

  it('generates a different login per server and uses it again on reconnect', async () => {
    const passwords = new Set<string>();
    for (let run = 0; run < 2; run++) {
      const operations = dependencies();
      const server = await disposableRestartServer(operations);
      const url = new URL(server.url);
      expect(url.password).to.match(/^[a-f0-9]{48}$/);
      expect(operations.docker.firstCall.args).to.include('POSTGRES_PASSWORD=' + url.password);
      passwords.add(url.password);
      await server.restart();
      expect(operations.waitForServer.alwaysCalledWithExactly(server.url)).to.equal(true);
      await server.cleanup();
    }
    expect(passwords.size).to.equal(2);
  });

  it('rejects a relative restart executable before starting any server', async () => {
    const previous = process.env.BILLING_TEST_DOCKER_CLI;
    try {
      process.env.BILLING_TEST_DOCKER_CLI = './docker';
      const [result] = await Promise.allSettled([disposableRestartServer()]);
      expect(result.status).to.equal('rejected');
      if (result.status === 'rejected') expect(result.reason.message).to.include('absolute path');
    } finally {
      if (previous === undefined) delete process.env.BILLING_TEST_DOCKER_CLI;
      else process.env.BILLING_TEST_DOCKER_CLI = previous;
    }
  });

  it('does not start a container when creation fails', async () => {
    const operations = dependencies();
    const failure = new Error('create rejected');
    operations.docker.onFirstCall().rejects(failure);

    const [result] = await Promise.allSettled([disposableRestartServer(operations)]);

    expect(result?.status).to.equal('rejected');
    if (result?.status === 'rejected') expect(result.reason).to.equal(failure);
    expect(operations.docker.callCount).to.equal(1);
    expect(operations.waitForServer.called).to.equal(false);
  });

  it('cleans up when start fails after successful creation', async () => {
    const operations = dependencies();
    const failure = new Error('port claimed before start');
    operations.docker.onSecondCall().rejects(failure);

    const [result] = await Promise.allSettled([disposableRestartServer(operations)]);

    expect(result?.status).to.equal('rejected');
    if (result?.status === 'rejected') expect(result.reason).to.equal(failure);
    expect(operations.docker.thirdCall.args).to.deep.equal(['rm', '-f', '-v', operations.docker.firstCall.args[2]]);
    expect(operations.waitForServer.called).to.equal(false);
  });

  it('cleans up when readiness fails', async () => {
    const operations = dependencies();
    const failure = new Error('readiness deadline');
    operations.waitForServer.rejects(failure);

    const [result] = await Promise.allSettled([disposableRestartServer(operations)]);

    expect(result?.status).to.equal('rejected');
    if (result?.status === 'rejected') expect(result.reason).to.equal(failure);
    expect(operations.docker.thirdCall.args[0]).to.equal('rm');
  });

  it('preserves both startup and cleanup failures', async () => {
    const operations = dependencies();
    const startupFailure = new Error('start failed');
    const cleanupFailure = new Error('cleanup failed');
    operations.docker.onSecondCall().rejects(startupFailure);
    operations.docker.onThirdCall().rejects(cleanupFailure);

    const [result] = await Promise.allSettled([disposableRestartServer(operations)]);

    expect(result?.status).to.equal('rejected');
    if (result?.status !== 'rejected') throw new Error('Fixture unexpectedly started.');

    expect(result.reason).to.be.instanceOf(AggregateError);
    expect((result.reason as AggregateError).errors).to.deep.equal([startupFailure, cleanupFailure]);
  });
});
