import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';

interface TelemetryModule {
  startTelemetry(): Promise<void>;
  shutdownTelemetry(): Promise<void>;
}

interface ProbeState {
  enabled: boolean;
  exporter: string;
  loads: string[];
  calls: string[];
  sdkOptions?: Record<string, unknown>;
  azureOptions?: Record<string, unknown>;
  failStarts: number;
  holdStart?: boolean;
  releaseStart?: () => void;
  failShutdowns?: number;
  startFailure?: Error;
}

async function loadActualModule(enabled: boolean, exporter = 'otlp') {
  const state: ProbeState = { enabled, exporter, loads: [], calls: [], failStarts: 0 };
  const key = `billing.telemetry.unit.${randomUUID()}`;

  Reflect.set(globalThis, Symbol.for(key), state);

  const urls = new Map<string, string>();
  const dataUrl = (source: string) => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;

  const mocked = (name: string, body: string) => {
    const url = dataUrl(`const s=globalThis[Symbol.for(${JSON.stringify(key)})];s.loads.push(${JSON.stringify(name)});${body}`);

    urls.set(name, url);
  };

  mocked('../config.js', `
    export const configService = {
      getBoolean: () => s.enabled,
      getString: key => key === 'telemetry.exporter' ? s.exporter : key,
      getNumber: () => 60000
    };
  `);
  mocked('@opentelemetry/sdk-node', `
    export class NodeSDK {
      constructor(options) {
        s.sdkOptions = options;
        s.calls.push('sdk.construct');
      }
      async start() {
        s.calls.push('sdk.start');
        if (s.holdStart) await new Promise(resolve => { s.releaseStart = resolve; });
        if (s.failStarts-- > 0) throw s.startFailure ?? new Error('synthetic start failure');
      }
      async shutdown() {
        s.calls.push('sdk.shutdown');
        if (s.failShutdowns-- > 0) throw new Error('synthetic cleanup failure');
      }
    }
  `);
  mocked('@opentelemetry/auto-instrumentations-node', `export function getNodeAutoInstrumentations(){s.calls.push('auto');return ['instrumentations'];}`);
  mocked('@opentelemetry/exporter-trace-otlp-http', `export class OTLPTraceExporter {constructor(o){this.options=o;}}`);
  mocked('@opentelemetry/exporter-metrics-otlp-http', `export class OTLPMetricExporter {constructor(o){this.options=o;}}`);
  mocked('@opentelemetry/sdk-metrics', `export class PeriodicExportingMetricReader {constructor(o){this.options=o;}}`);
  mocked('@opentelemetry/sdk-trace-base', `export class BatchSpanProcessor {constructor(exporter){this.exporter=exporter;}}`);
  mocked('@opentelemetry/resources', `export function resourceFromAttributes(attributes){return {attributes};}`);
  mocked('@opentelemetry/semantic-conventions', `export const ATTR_SERVICE_NAME='service.name',ATTR_SERVICE_VERSION='service.version';`);
  mocked('@azure/monitor-opentelemetry', `
    export function useAzureMonitor(options) {
      s.azureOptions = options;
      s.calls.push('azure.start');
      if (s.failStarts-- > 0) throw new Error('synthetic Azure start failure');
    }
    export async function shutdownAzureMonitor() {
      s.calls.push('azure.shutdown');
    }
  `);

  const actual = (file: string): string => {
    const existing = urls.get(file);

    if (existing)
      return existing;

    const source = readFileSync(new URL(`../../../src/telemetry/${file.replace(/\.js$/, '.ts')}`, import.meta.url), 'utf8');

    const compiled = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      transformers: {
        before: [context => root => {
          const visit: ts.Visitor = node => {
            if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
              if (node.importClause?.isTypeOnly)
                return node;

              const name = node.moduleSpecifier.text;
              const replacement = urls.get(name) ?? (name.startsWith('./') ? actual(name.slice(2)) :
                name === '../http/limiting/RateLimitCounter.js' ? actual(name) : undefined);

              if (!replacement)
                throw new Error(`Unexpected actual import: ${name}`);

              return context.factory.updateImportDeclaration(node, node.modifiers, node.importClause,
                context.factory.createStringLiteral(replacement), node.attributes);
            }

            const argument = ts.isCallExpression(node) ? node.arguments[0] : undefined;

            if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
              node.arguments.length === 1 && argument && ts.isStringLiteral(argument)) {
              const name = argument.text;
              const replacement = urls.get(name);

              if (!replacement)
                throw new Error(`Unexpected dynamic import: ${name}`);

              return context.factory.updateCallExpression(node, node.expression, node.typeArguments,
                [context.factory.createStringLiteral(replacement)]);
            }

            return ts.visitEachChild(node, visit, context);
          };

          return ts.visitNode(root, visit) as ts.SourceFile;
        }]
      }
    }).outputText;

    const url = dataUrl(compiled + `\n// ${key}`);

    urls.set(file, url);

    return url;
  };

  const module = await import(actual('instrumentation.js')) as TelemetryModule;

  return { state, module, release: () => Reflect.deleteProperty(globalThis, Symbol.for(key)) };
}

describe('instrumentation', () => {
  describe('startTelemetry', () => {
    it('does not load telemetry SDKs or exporters when disabled', async () => {
      const probe = await loadActualModule(false);

      try {
        await probe.module.startTelemetry();
        await probe.module.shutdownTelemetry();

        expect(probe.state.loads.filter(name => name.startsWith('@'))).to.deep.equal([]);
        expect(probe.state.calls).to.deep.equal([]);
      } finally { probe.release(); }
    });

    it('preserves OTLP resource, exporters, privacy processors and shutdown', async () => {
      const probe = await loadActualModule(true);

      try {
        await probe.module.startTelemetry();

        expect(probe.state.loads).not.to.include('@azure/monitor-opentelemetry');

        const options = probe.state.sdkOptions!;

        expect(options.resource).to.deep.equal({ attributes: { 'service.name': 'telemetry.serviceName', 'service.version': 'telemetry.serviceVersion' } });
        expect(options.instrumentations).to.deep.equal([['instrumentations']]);

        const processors = options.spanProcessors as Array<{ onEnd?: (span: unknown) => void; exporter?: { options: unknown } }>;

        const span = {
          attributes: { 'http.route': '/safe', secret: 'private' },
          status: { code: 2, message: 'private' },
          events: [],
          links: []
        };

        processors[0]!.onEnd!(span);

        expect(span.attributes).to.deep.equal({ 'http.route': '/safe' });
        expect(span.status).to.deep.equal({ code: 2 });
        expect(processors[1]!.exporter?.options).to.deep.equal({ url: 'telemetry.tracesUrl' });
        expect(options.metricReader).to.have.property('options').that.deep.equals({ exporter: { options: { url: 'telemetry.metricsUrl' } }, exportIntervalMillis: 60000 });

        await probe.module.shutdownTelemetry();

        expect(probe.state.calls).to.deep.equal(['auto', 'sdk.construct', 'sdk.start', 'sdk.shutdown']);
      } finally { probe.release(); }
    });

    it('loads only Azure dependencies and preserves Azure privacy/options', async () => {
      const previous = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING;

      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = 'synthetic-connection';

      const probe = await loadActualModule(true, 'azure-monitor');

      try {
        await probe.module.startTelemetry();

        expect(probe.state.loads).not.to.include('@opentelemetry/sdk-node');
        expect(probe.state.loads).not.to.include('@opentelemetry/auto-instrumentations-node');

        const options = probe.state.azureOptions!;

        expect(options.azureMonitorExporterOptions).to.deep.equal({ connectionString: 'synthetic-connection' });
        expect(options).to.include({ samplingRatio: 1, tracesPerSecond: 0, enableLiveMetrics: false, enableStandardMetrics: true });
        expect(options.browserSdkLoaderOptions).to.deep.equal({ enabled: false });
        expect(options.instrumentationOptions).to.deep.equal({
          http: { enabled: true },
          postgreSql: { enabled: false },
          redis: { enabled: false },
          redis4: { enabled: false },
          winston: { enabled: true }
        });
        expect(options.spanProcessors).to.have.length(1);
        expect(options.logRecordProcessors).to.have.length(1);

        const processors = options.spanProcessors as Array<{ onEnd: (span: unknown) => void }>;

        const span = {
          attributes: { 'http.route': '/safe', secret: 'private' },
          status: { code: 2, message: 'private' },
          events: [],
          links: []
        };

        processors[0]!.onEnd(span);

        expect(span.attributes).to.deep.equal({ 'http.route': '/safe' });
        expect(span.status).to.deep.equal({ code: 2 });

        await probe.module.shutdownTelemetry();

        expect(probe.state.calls).to.deep.equal(['azure.start', 'azure.shutdown']);
      } finally {
        probe.release();

        if (previous === undefined)
          delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING;
        else process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = previous;
      }
    });

    it('admits one concurrent initialization', async () => {
      const probe = await loadActualModule(true);

      try {
        await Promise.all([probe.module.startTelemetry(), probe.module.startTelemetry(), probe.module.startTelemetry()]);

        expect(probe.state.calls.filter(call => call === 'sdk.construct')).to.have.length(1);
        expect(probe.state.calls.filter(call => call === 'sdk.start')).to.have.length(1);

        await probe.module.shutdownTelemetry();
      } finally { probe.release(); }
    });

    it('clears failed initialization so a later start can retry', async () => {
      const probe = await loadActualModule(true);

      try {
        probe.state.failStarts = 1;

        let rejected = false;

        try { await probe.module.startTelemetry(); } catch { rejected = true; }

        expect(rejected).to.equal(true);

        await probe.module.startTelemetry();

        expect(probe.state.calls.filter(call => call === 'sdk.start')).to.have.length(2);

        await probe.module.shutdownTelemetry();
      } finally { probe.release(); }
    });

    it('waits for initialization before shutting down', async () => {
      const probe = await loadActualModule(true);

      try {
        probe.state.holdStart = true;

        const start = probe.module.startTelemetry();

        while (!probe.state.releaseStart)
          await new Promise(resolve => setImmediate(resolve));

        const shutdown = probe.module.shutdownTelemetry();

        expect(probe.state.calls).not.to.include('sdk.shutdown');

        probe.state.releaseStart();
        await Promise.all([start, shutdown]);

        expect(probe.state.calls).to.deep.equal(['auto', 'sdk.construct', 'sdk.start', 'sdk.shutdown']);
      } finally { probe.release(); }
    });

    it('preserves the startup error when failed-candidate cleanup also rejects', async () => {
      const probe = await loadActualModule(true);

      try {
        const original = new Error('synthetic original startup failure');

        probe.state.startFailure = original;
        probe.state.failStarts = 1;
        probe.state.failShutdowns = 1;

        let failure: unknown;

        try {
          await probe.module.startTelemetry();
        } catch (error) {
          failure = error;
        }

        expect(failure).to.equal(original);
        expect(probe.state.calls.filter(call => call === 'sdk.shutdown')).to.have.length(1);

        await probe.module.startTelemetry();

        expect(probe.state.calls.filter(call => call === 'sdk.start')).to.have.length(2);

        await probe.module.shutdownTelemetry();
      } finally {
        probe.release();
      }
    });

    it('joins concurrent Azure starts and permits retry after failure', async () => {
      const previous = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING;

      process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = 'synthetic-connection';

      const probe = await loadActualModule(true, 'azure-monitor');

      try {
        probe.state.failStarts = 1;

        const failed = await Promise.allSettled([probe.module.startTelemetry(), probe.module.startTelemetry()]);

        expect(failed.map(result => result.status)).to.deep.equal(['rejected', 'rejected']);

        await Promise.all([probe.module.startTelemetry(), probe.module.startTelemetry()]);

        expect(probe.state.calls).to.deep.equal(['azure.start', 'azure.start']);

        await probe.module.shutdownTelemetry();

        expect(probe.state.calls.at(-1)).to.equal('azure.shutdown');
      } finally {
        probe.release();

        if (previous === undefined)
          delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING;
        else process.env.APPLICATIONINSIGHTS_CONNECTION_STRING = previous;
      }
    });
  });
});
