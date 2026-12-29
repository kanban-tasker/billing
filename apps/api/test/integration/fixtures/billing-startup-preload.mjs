import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';

const phaseKey = Symbol.for('billing.test.startup.phase');
const phaseNames = new Set([
  'preload-ready', 'config-ready', 'dependencies-ready',
  'telemetry-start', 'telemetry-complete', 'schema-start', 'schema-complete',
  'scheduler-start', 'scheduler-complete', 'listen-requested'
]);
const booleanNames = [
  'portMatchesExpected', 'databasePostgres', 'migrationsExplicit',
  'memoryRateLimits', 'providersDisabled', 'telemetryDisabled'
];
const configUrl = new URL('../../../dist/config.js', import.meta.url).href;
const indexUrl = new URL('../../../dist/index.js', import.meta.url).href;
const sourceHashes = new Map([
  [configUrl, '4b876ec7c7d0bdeb445438801b31f2789463024dcbe93e4c5943a12d9412bde0'],
  [indexUrl, '585978d75117db728a186a4d8b53bb42610821001e7d4220a71aa6ca8c4b2cce']
]);

export function sanitizeStartupPhase(phase, flags = {}) {
  if (!phaseNames.has(phase))
    return undefined;

  const record = { phase };

  for (const name of booleanNames) {
    if (typeof flags[name] === 'boolean')
      record[name] = flags[name];
  }

  return record;
}

function phaseStatement(phase, flags = '{}') {
  return `globalThis[Symbol.for('billing.test.startup.phase')]('${phase}', ${flags});`;
}

function replaceExactlyOnce(source, original, replacement) {
  if (source.split(original).length !== 2) {
    throw new Error('Pinned startup diagnostic source shape changed.');
  }

  return source.replace(original, replacement);
}

function instrumentConfig(source) {
  const flags = `{
    portMatchesExpected: configService.getNumber('http.port') === Number(process.env.PORT),
    databasePostgres: configService.getString('database.client') === 'pg',
    migrationsExplicit: configService.getString('runtime.migrations') === 'explicit',
    memoryRateLimits: configService.getString('rateLimits.storage') === 'memory',
    providersDisabled: ['stripe', 'paypal', 'apple', 'googlePlay'].every(
        (provider) => !configService.getBoolean(provider + '.enabled')),
    telemetryDisabled: !configService.getBoolean('telemetry.enabled')
  }`;

  return replaceExactlyOnce(source, '//# sourceMappingURL=config.js.map',
    phaseStatement('config-ready', flags) + '\n//# sourceMappingURL=config.js.map');
}

function instrumentIndex(source) {
  let result = replaceExactlyOnce(source, 'await startTelemetry();', [
    phaseStatement('dependencies-ready'), phaseStatement('telemetry-start'),
    'await startTelemetry();', phaseStatement('telemetry-complete')
  ].join('\n'));

  result = replaceExactlyOnce(result,
    'await container.get(TYPES.RuntimeDatabaseDao).assertCompatible();', [
      phaseStatement('schema-start'),
      'await container.get(TYPES.RuntimeDatabaseDao).assertCompatible();',
      phaseStatement('schema-complete')
    ].join('\n'));
  result = replaceExactlyOnce(result,
    'if (activeHosting)\n    await scheduler.start(readScheduleOptions());', [
      'if (activeHosting) {',
      '    ' + phaseStatement('scheduler-start'),
      '    await scheduler.start(readScheduleOptions());',
      '    ' + phaseStatement('scheduler-complete'),
      '}'
    ].join('\n'));

  return replaceExactlyOnce(result, 'const server = app.listen(port, () => {',
    phaseStatement('listen-requested', '{ portMatchesExpected: port === Number(process.env.PORT) }') +
    '\nconst server = app.listen(port, () => {');
}

export function instrumentStartupSource(url, source) {
  const expectedHash = sourceHashes.get(url);

  if (!expectedHash)
    return source;

  const bytes = Buffer.from(source);

  if (createHash('sha256').update(bytes).digest('hex') !== expectedHash) {
    throw new Error('Pinned startup diagnostic compiled source changed.');
  }

  const text = bytes.toString('utf8').replaceAll('\r\n', '\n');

  return url === configUrl ? instrumentConfig(text) : instrumentIndex(text);
}

export function createStartupLoadHook() {
  return (url, context, nextLoad) => {
    const loaded = nextLoad(url, context);

    if (!sourceHashes.has(url))
      return loaded;

    return { ...loaded, source: instrumentStartupSource(url, loaded.source) };
  };
}

const enabled = process.env.BILLING_PROCESS_STARTUP_DIAGNOSTICS === 'true' &&
  process.env.BILLING_PROCESS_STARTUP_PHASE_DIAGNOSTICS === 'true';
if (enabled) {
  let emitted = 0;

  globalThis[phaseKey] = (phase, flags) => {
    const record = sanitizeStartupPhase(phase, flags);

    if (!record || emitted >= 10)
      return;

    emitted++;
    console.info('BILLING_STARTUP_PHASE ' + JSON.stringify(record));
  };
  registerHooks({ load: createStartupLoadHook() });
  globalThis[phaseKey]('preload-ready');
}
