import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { expect } from 'chai';
import ts from 'typescript';

const execute = promisify(execFile);
const entrypoint = new URL('../../../src/index.ts', import.meta.url);
const privacyProcessor = new URL('../../../src/telemetry/SafeAzureMonitorLogRecordProcessor.ts', import.meta.url);

// Use the actual Docker loader, distro, Winston instrumentation and the distro's
// own SDK classes. Only the exporter HTTP client is replaced; no service starts.
const probe = String.raw`
  import assert from 'node:assert/strict';
  import { createRequire } from 'node:module';
  const watchdog = setTimeout(() => process.exit(2), 40000);
  const preload = process.argv[1] === 'preload';
  let winston;
  if (preload) winston = (await import('winston')).default;
  const require = createRequire(import.meta.url);
  const azureRequire = createRequire(require.resolve('@azure/monitor-opentelemetry'));
  const { InMemoryLogRecordExporter, SimpleLogRecordProcessor } = azureRequire('@opentelemetry/sdk-logs');
  const { useAzureMonitor, shutdownAzureMonitor } = await import('@azure/monitor-opentelemetry');
  const { createHttpHeaders } = await import('@azure/core-rest-pipeline');
  const { SafeAzureMonitorLogRecordProcessor } = await import(process.argv[2]);
  const exporter = new InMemoryLogRecordExporter();
  const processor = new SimpleLogRecordProcessor({ exporter });
  let logger;
  try {
    useAzureMonitor({
      azureMonitorExporterOptions: {
        connectionString: 'InstrumentationKey=00000000-0000-4000-8000-000000000000;IngestionEndpoint=http://127.0.0.1:1',
        disableOfflineStorage: true,
        httpClient: { async sendRequest(request) {
          assert.equal(new URL(request.url).origin, 'http://127.0.0.1:1');
          return { request, status: 200, headers: createHttpHeaders(),
            bodyAsText: '{"itemsReceived":1,"itemsAccepted":1,"errors":[]}' };
        } }
      },
      samplingRatio: 1, tracesPerSecond: 0,
      enableLiveMetrics: false, enableStandardMetrics: false,
      browserSdkLoaderOptions: { enabled: false },
      instrumentationOptions: {
        http: { enabled: false }, azureSdk: { enabled: false }, mongoDb: { enabled: false },
        mySql: { enabled: false }, postgreSql: { enabled: false }, redis: { enabled: false },
        redis4: { enabled: false }, bunyan: { enabled: false }, winston: { enabled: true }
      },
      logRecordProcessors: [new SafeAzureMonitorLogRecordProcessor(), processor]
    });
    if (!winston) winston = (await import('winston')).default;
    logger = winston.createLogger({ level: 'info', transports: [new winston.transports.Console({ silent: true })] });
    logger.info('billing.stage-timing', {
      operation: 'status', stage: 'pool-acquire', pool: 'financial', outcome: 'success',
      durationMs: 7, timingMeasured: true, privateToken: 'private-fixture-value'
    });
    await new Promise(resolve => setImmediate(resolve));
    await processor.forceFlush();
    const records = exporter.getFinishedLogRecords();
    for (const record of records) {
      assert.equal(record.body, 'billing.stage-timing');
      assert.equal(record.attributes.stage, 'pool-acquire');
      assert.equal(record.attributes.durationMs, 7);
      assert.equal(record.attributes.timingMeasured, true);
      assert.equal(JSON.stringify(record.attributes).includes('private-fixture-value'), false);
    }
    process.stdout.write(JSON.stringify({ records: records.length, transports: logger.transports.length }) + '\n');
  } finally {
    logger?.close();
    await shutdownAzureMonitor();
    clearTimeout(watchdog);
  }
`;

async function exportProbe(preload: boolean): Promise<{ records: number; transports: number }> {
  const result = await execute(process.execPath, [
    '--import', '@azure/monitor-opentelemetry/loader', '--import', 'tsx',
    '--input-type=module', '-e', probe, preload ? 'preload' : 'ordered', privacyProcessor.href
  ], {
    cwd: new URL('../../../../../', import.meta.url), timeout: 45_000, maxBuffer: 8192,
    env: { ...process.env, APPLICATIONINSIGHTS_STATSBEAT_DISABLED: 'true', OTEL_NODE_RESOURCE_DETECTORS: 'none' }
  });
  expect(result.stderr).to.equal('');
  return JSON.parse(result.stdout.trim()) as { records: number; transports: number };
}

function hasOrderedBootstrap(text: string): boolean {
  const source = ts.createSourceFile('index.ts', text, ts.ScriptTarget.Latest, true);
  const allowed = new Set(['./telemetry/instrumentation.js', './telemetry/StartupStageDiagnostics.js']);
  const earlyComposition = source.statements.some(statement => ts.isImportDeclaration(statement) &&
    !statement.importClause?.isTypeOnly && ts.isStringLiteral(statement.moduleSpecifier) &&
    !allowed.has(statement.moduleSpecifier.text));
  const actions = source.statements.filter(statement => !ts.isImportDeclaration(statement))
    .map(statement => statement.getText(source).replace(/\s+/g, ''));
  return !earlyComposition && actions.length === 2 &&
    actions[0] === "awaitnewStartupStageDiagnostics().measureAsync('telemetry',()=>startTelemetry());" &&
    actions[1] === "awaitimport('./startApplication.js');";
}

describe('Telemetry startup export', function () {
  this.timeout(60_000);

  it('demonstrates the actual-loader loss when Winston is imported before SDK startup', async () => {
    expect(await exportProbe(true)).to.deep.equal({ records: 0, transports: 1 });
  });

  it('exports a private-data-free stage record using the production entrypoint import order', async () => {
    const text = readFileSync(entrypoint, 'utf8');
    expect(await exportProbe(!hasOrderedBootstrap(text))).to.deep.equal({ records: 1, transports: 2 });
  });

  it('rejects missing awaits, missing initialization, and composition before SDK startup', () => {
    const text = readFileSync(entrypoint, 'utf8');
    expect(hasOrderedBootstrap(text)).to.equal(true);
    expect(hasOrderedBootstrap(text.replace('await new', 'new'))).to.equal(false);
    expect(hasOrderedBootstrap(text.replace('await import', 'import'))).to.equal(false);
    expect(hasOrderedBootstrap(text.replace('() => startTelemetry()', '() => shutdownTelemetry()'))).to.equal(false);
    const lines = text.trimEnd().split('\n');
    [lines[lines.length - 2], lines[lines.length - 1]] = [lines[lines.length - 1]!, lines[lines.length - 2]!];
    expect(hasOrderedBootstrap(lines.join('\n'))).to.equal(false);
  });
});
