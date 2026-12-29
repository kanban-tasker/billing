import { expect } from 'chai';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import type { Knex } from 'knex';
import { context, ROOT_CONTEXT, trace, type Context, type ContextManager } from '@opentelemetry/api';
import sinon from 'sinon';
import { StageTimingDiagnostics, type TimingStage, type TransportRetirementReason,
  type TransportRetirementPhase } from '../../../src/telemetry/StageTimingDiagnostics.js';
import { configService } from '../../../src/config.js';
import { WinstonLoggerService } from '../../../src/logging/WinstonLoggerService.js';
import { sanitizeLogRecord } from '../../../src/telemetry/SafeAzureMonitorLogRecordProcessor.js';
import type { SdkLogRecord } from '@opentelemetry/sdk-logs';
import type { LoggerService } from '../../../src/logging/LoggerService.js';
import { DatabaseStageTiming } from '../../../src/telemetry/DatabaseStageTiming.js';

class TimingContext implements ContextManager {
  private readonly storage = new AsyncLocalStorage<Context>();
  active(): Context { return this.storage.getStore() ?? ROOT_CONTEXT; }
  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(value: Context, fn: F, thisArg?: ThisParameterType<F>, ...args: A): ReturnType<F> {
    return this.storage.run(value, () => fn.apply(thisArg, args));
  }
  bind<T>(_value: Context, target: T): T { return target; }
  enable(): this { return this; }
  disable(): this { this.storage.disable(); return this; }
}

function fixture(maximum = 64) {
  const events: Record<string, unknown>[] = [];
  const diagnostics = new StageTimingDiagnostics(true, maximum);
  const logger: LoggerService = { debug() {}, warn() {}, error() {}, info(_message, meta) { events.push(meta!); } };
  diagnostics.bindLogger(logger);
  return { diagnostics, events };
}

describe('StageTimingDiagnostics', () => {
  beforeEach(() => context.setGlobalContextManager(new TimingContext().enable()));
  afterEach(() => { context.disable(); sinon.restore(); });

  describe('runRequest', () => {
    it('does no scope, clock, pressure or logger work while disabled', () => {
      const clock = sinon.stub().throws(new Error('must not run'));
      const pressure = sinon.stub().throws(new Error('must not run'));
      const diagnostics = new StageTimingDiagnostics(false, 64, clock, pressure);
      const work = sinon.spy();
      diagnostics.runRequest('status', '1'.repeat(32), finish => { work(); finish('success'); });
      expect(work.calledOnce).to.equal(true);
      expect(clock.called || pressure.called).to.equal(false);
      expect(diagnostics.start('service-auth')).to.equal(undefined);
    });

    it('keeps concurrent scopes separate and preserves original failures without private metadata', async () => {
      const { diagnostics, events } = fixture();
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const failure = new Error('private SQL, account and credential');
      let first!: PromiseLike<void>;
      diagnostics.runRequest('status', '1'.repeat(32), finish => {
        first = diagnostics.measure('service-auth', () => held).then(() => finish('success'));
      });
      diagnostics.runRequest('entitlements', '2'.repeat(32), finish => {
        diagnostics.start('service-client')?.('failed');
        finish('failed', 401);
      });
      release();
      await first;
      let observed: unknown;
      diagnostics.runRequest('status', '3'.repeat(32), finish => {
        try { diagnostics.measure('service-auth', () => { throw failure; }); } catch (error) { observed = error; }
        finish('failed', 500);
      });
      expect(observed).to.equal(failure);
      expect(events.filter(event => event.requestId === '1'.repeat(32)).every(event => event.operation === 'status')).to.equal(true);
      expect(events.filter(event => event.requestId === '2'.repeat(32)).every(event => event.operation === 'entitlements')).to.equal(true);
      expect(JSON.stringify(events)).not.to.contain(failure.message);
    });

    it('bounds emitted events and reports dropped and invalid-stage coverage', () => {
      const { diagnostics, events } = fixture(2);
      diagnostics.runRequest('status', '1'.repeat(32), finish => {
        for (let index = 0; index < 5; index++) diagnostics.start('service-auth')?.('success');
        diagnostics.start('private SQL statement' as TimingStage);
        finish('success', 200);
      });
      expect(events).to.have.length(2);
      expect(events.at(-1)).to.include({ diagnosticCoverage: 'dropped', droppedStages: 5, statusCode: 200 });
      expect(JSON.stringify(events)).not.to.contain('private SQL');
    });

    it('retains the hard event cap for invalid constructor values and rejects forged request stages', () => {
      const { diagnostics, events } = fixture(NaN);
      diagnostics.runRequest('status', '1'.repeat(32), finish => {
        for (let index = 0; index < 100; index++) diagnostics.start('service-auth')?.('success');
        diagnostics.start('request');
        finish('success');
      });
      expect(events).to.have.length(64);
      expect(events.at(-1)).to.include({ diagnosticCoverage: 'dropped', droppedStages: 38 });
    });

    it('never exports zero or malformed trace identities and rejects private request identifiers', () => {
      const { diagnostics, events } = fixture();
      const parent = trace.setSpan(ROOT_CONTEXT, trace.wrapSpanContext({ traceId: '0'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }));
      context.with(parent, () => diagnostics.runRequest('status', '1'.repeat(32), finish => finish('success')));
      diagnostics.runRequest('status', 'private@example.test', finish => finish('success'));
      expect(events).to.have.length(1);
      expect(events[0]).not.to.have.property('traceId');
      expect(JSON.stringify(events)).not.to.contain('private');
    });

    it('preserves pending coverage on abort and correlates bounded late completion', () => {
      const { diagnostics, events } = fixture();
      diagnostics.runRequest('usage-summary', '1'.repeat(32), finish => {
        const query = diagnostics.start('query-execution', 'financial');
        finish('aborted');
        query?.('success');
      });
      expect(events[0]).to.include({ stage: 'request', outcome: 'aborted', diagnosticCoverage: 'pending', pendingStages: 1 });
      expect(events[1]).to.include({ stage: 'query-execution', afterRequestEnd: true, requestId: '1'.repeat(32) });
    });

    it('isolates logger, clock and pressure failures without invoking business work twice', () => {
      const diagnostics = new StageTimingDiagnostics(true, NaN, () => { throw new Error('private clock'); },
        () => { throw new Error('private pressure'); });
      diagnostics.bindLogger({ debug() {}, warn() {}, error() {}, info() { throw new Error('private exporter'); } });
      const work = sinon.spy();
      diagnostics.runRequest('status', '1'.repeat(32), finish => { work(); diagnostics.start('service-auth'); finish('success'); });
      expect(work.calledOnce).to.equal(true);
      const failure = new Error('business failure');
      expect(() => diagnostics.runRequest('status', '1'.repeat(32), () => { throw failure; })).to.throw(failure);
    });

    it('preserves exact trace correlation through production Winston JSON and safe log processing', () => {
      const traceId = 'a'.repeat(32);
      const parent = trace.setSpan(ROOT_CONTEXT, trace.wrapSpanContext({ traceId, spanId: 'b'.repeat(16), traceFlags: 1 }));
      sinon.stub(configService, 'getString').callsFake(key => key === 'nodeEnv' ? 'production' : key === 'logging.level' ? 'info' : 'billing-api');
      const output: string[] = [];
      const write = sinon.stub(process.stdout, 'write').callsFake(chunk => { output.push(String(chunk)); return true; });
      try {
        const diagnostics = new StageTimingDiagnostics(true);
        diagnostics.bindLogger(new WinstonLoggerService());
        const database = Object.assign(new EventEmitter(), { client: { pool: new EventEmitter() } });
        const observer = new DatabaseStageTiming(database as unknown as Knex, 'limiter', diagnostics);
        context.with(parent, () => diagnostics.runRequest('status', '1'.repeat(32), finish => {
          database.client.pool.emit('acquireRequest', 1);
          database.client.pool.emit('acquireSuccess', 1);
          const query = { __knexQueryUid: 'private-query', sql: 'private SQL', bindings: ['private credential'] };
          database.emit('query', query);
          database.emit('query-error', { code: '55P03', message: 'private database message' }, query);
          diagnostics.captureTransportRetirement('leased')?.('server-error');
          finish('failed', 503);
        }));
        observer.dispose();
      } finally { write.restore(); }
      const formatted = output.map(line => JSON.parse(line) as Record<string, unknown>);
      expect(formatted).to.have.length(4);
      for (const value of formatted) {
        const record = { body: value.message, attributes: { ...value },
          setBody(body: unknown) { this.body = body; },
          setAttributes(attributes: Record<string, unknown>) { Object.assign(this.attributes, attributes); }
        };
        sanitizeLogRecord(record as unknown as SdkLogRecord);
        expect(record.body).to.equal('billing.stage-timing');
        expect(record.attributes).to.include({ traceId, requestId: '1'.repeat(32), operation: 'status', timingMeasured: true });
        if (value.stage === 'transport-retirement') {
          expect(record.attributes).to.include({ transportReason: 'server-error', transportPhase: 'leased' });
        }
      }
      expect(formatted[0]).to.include({ stage: 'pool-acquire', pool: 'limiter' });
      expect(formatted[1]).to.include({ stage: 'query-execution', failureFamily: 'lock-timeout' });
      expect(formatted[2]).to.include({ stage: 'transport-retirement', transportReason: 'server-error', transportPhase: 'leased' });
      expect(formatted[3]).to.include({ stage: 'request', statusCode: 503, outcome: 'failed' });
      expect(formatted[2]?.processWindowCpuMs).to.be.a('number').and.at.least(0);
      expect(formatted[2]?.processWindowEventLoopUtilization).to.be.a('number').and.within(0, 1);
      expect(JSON.stringify(formatted)).not.to.match(/private|55P03/);
    });
  });

  describe('captureTransportRetirement', () => {
    for (const maximum of [1, 64]) {
      for (const late of [false, true]) {
        it(`reserves exactly one first-fault slot at cap ${maximum}, late=${late}`, () => {
          const { diagnostics, events } = fixture(maximum);
          diagnostics.runRequest('status', '1'.repeat(32), finish => {
            const first = diagnostics.captureTransportRetirement('leased');
            const second = diagnostics.captureTransportRetirement('initializing');
            for (let index = 0; index < 100; index++) diagnostics.start('query-execution', 'limiter')?.('success');
            if (late) finish('aborted');
            first?.('io-inactivity');
            first?.('socket-error');
            second?.('server-error');
            if (!late) finish('failed', 503);
          });
          expect(events).to.have.length(maximum + 1);
          expect(events.filter(event => event.stage === 'transport-retirement')).to.have.length(1);
          expect(events.find(event => event.stage === 'transport-retirement')).to.include({
            transportReason: 'io-inactivity', transportPhase: 'leased', afterRequestEnd: late,
            diagnosticCoverage: 'dropped', droppedStages: 101 - maximum, pendingStages: 0
          });
        });
      }
    }

    it('measures the failure-only lease pressure window using existing process-wide signals', () => {
      let now = 100;
      let sample = 0;
      const events: Record<string, unknown>[] = [];
      const diagnostics = new StageTimingDiagnostics(true, 64, () => now, () => ({
        cpu: { user: ++sample * 1000, system: 0 }, loop: { active: sample * 3, idle: sample, utilization: 0.75 }
      }));
      diagnostics.bindLogger({ debug() {}, warn() {}, error() {}, info(_message, meta) { events.push(meta!); } });
      diagnostics.runRequest('status', '1'.repeat(32), finish => {
        const retire = diagnostics.captureTransportRetirement('leased');
        now = 1350;
        retire?.('io-inactivity');
        finish('failed', 503);
      });
      expect(events[0]).to.include({ durationMs: 1250, timingMeasured: true,
        processWindowCpuMs: 1, processWindowEventLoopUtilization: 0.75 });
    });

    it('rejects forged metadata and does no diagnostic work outside an enabled request', () => {
      const { diagnostics, events } = fixture();
      diagnostics.runRequest('status', '1'.repeat(32), finish => {
        expect(diagnostics.captureTransportRetirement('private SQL' as TransportRetirementPhase)).to.equal(undefined);
        diagnostics.captureTransportRetirement('leased')?.('private credential' as TransportRetirementReason);
        finish('failed', 503);
      });
      expect(events).to.have.length(1);
      expect(events[0]).to.include({ diagnosticCoverage: 'dropped' });
      expect(JSON.stringify(events)).not.to.contain('private');
      const clock = sinon.stub().throws();
      const disabled = new StageTimingDiagnostics(false, 64, clock, clock);
      disabled.runRequest('status', '2'.repeat(32), () => {
        expect(disabled.captureTransportRetirement('leased')).to.equal(undefined);
      });
      expect(clock.called).to.equal(false);
    });
  });
});
