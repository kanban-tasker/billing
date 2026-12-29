import type { Context } from '@opentelemetry/api';
import type { LogRecordProcessor, SdkLogRecord } from '@opentelemetry/sdk-logs';
import { sanitizeLogMessage, sanitizeLogMetadata } from './SafeTelemetry.js';

export function sanitizeLogRecord(logRecord: SdkLogRecord): void {
  logRecord.setBody(sanitizeLogMessage(logRecord.body));
  const sanitizedAttributes = sanitizeLogMetadata(logRecord.attributes as Record<string, unknown>);
  for (const name of Object.keys(logRecord.attributes)) {
    delete logRecord.attributes[name];
  }
  logRecord.setAttributes(sanitizedAttributes);
}

export class SafeAzureMonitorLogRecordProcessor implements LogRecordProcessor {
  onEmit(logRecord: SdkLogRecord, _context?: Context): void {
    sanitizeLogRecord(logRecord);
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
}
