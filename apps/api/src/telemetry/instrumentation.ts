import type { NodeSDK } from '@opentelemetry/sdk-node';
import { configService } from '../config.js';
import { SafeAzureMonitorSpanProcessor } from './SafeAzureMonitorSpanProcessor.js';
import { SafeAzureMonitorLogRecordProcessor } from './SafeAzureMonitorLogRecordProcessor.js';

let sdk: NodeSDK | undefined;
let azureMonitorStarted = false;
let initialization: Promise<void> | undefined;

export async function startTelemetry(): Promise<void> {
  if (!configService.getBoolean('telemetry.enabled') || sdk || azureMonitorStarted) return;

  if (initialization)
    return initialization;

  initialization = initializeTelemetry();

  try {
    await initialization;
  } finally {
    initialization = undefined;
  }
}

async function initializeTelemetry(): Promise<void> {
  const [{ resourceFromAttributes }, { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION }] = await Promise.all([
    import('@opentelemetry/resources'),
    import('@opentelemetry/semantic-conventions')
  ]);

  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: configService.getString('telemetry.serviceName'),
    [ATTR_SERVICE_VERSION]: configService.getString('telemetry.serviceVersion')
  });

  if (configService.getString('telemetry.exporter') === 'azure-monitor') {
    const connectionString = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING;
    if (!connectionString) {
      throw new Error('Azure Monitor telemetry requires APPLICATIONINSIGHTS_CONNECTION_STRING.');
    }
    const { useAzureMonitor } = await import('@azure/monitor-opentelemetry');
    useAzureMonitor({
      azureMonitorExporterOptions: {
        connectionString
      },
      resource,
      samplingRatio: 1,
      tracesPerSecond: 0,
      enableLiveMetrics: false,
      enableStandardMetrics: true,
      browserSdkLoaderOptions: {
        enabled: false
      },
      instrumentationOptions: {
        http: { enabled: true },
        postgreSql: { enabled: false },
        redis: { enabled: false },
        redis4: { enabled: false },
        winston: { enabled: true }
      },
      spanProcessors: [new SafeAzureMonitorSpanProcessor()],
      logRecordProcessors: [new SafeAzureMonitorLogRecordProcessor()]
    });
    azureMonitorStarted = true;
    return;
  }

  const [
    { NodeSDK },
    { getNodeAutoInstrumentations },
    { OTLPTraceExporter },
    { OTLPMetricExporter },
    { PeriodicExportingMetricReader },
    { BatchSpanProcessor }
  ] = await Promise.all([
    import('@opentelemetry/sdk-node'),
    import('@opentelemetry/auto-instrumentations-node'),
    import('@opentelemetry/exporter-trace-otlp-http'),
    import('@opentelemetry/exporter-metrics-otlp-http'),
    import('@opentelemetry/sdk-metrics'),
    import('@opentelemetry/sdk-trace-base')
  ]);

  const candidate = new NodeSDK({
    resource,
    spanProcessors: [
      new SafeAzureMonitorSpanProcessor(),
      new BatchSpanProcessor(new OTLPTraceExporter({ url: configService.getString('telemetry.tracesUrl') }))
    ],
    metricReader: new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter({ url: configService.getString('telemetry.metricsUrl') }),
      exportIntervalMillis: configService.getNumber('telemetry.metricsIntervalMs')
    }),
    instrumentations: [getNodeAutoInstrumentations()]
  });

  try {
    await candidate.start();
    sdk = candidate;
  } catch (error) {
    try {
      await candidate.shutdown();
    } catch {
      // Failed cleanup must not replace the original initialization failure.
    }

    throw error;
  }
}

export async function shutdownTelemetry(): Promise<void> {
  if (initialization)
    await initialization;

  if (sdk) {
    await sdk.shutdown();
    sdk = undefined;
  }
  if (azureMonitorStarted) {
    const { shutdownAzureMonitor } = await import('@azure/monitor-opentelemetry');
    await shutdownAzureMonitor();
    azureMonitorStarted = false;
  }
}
