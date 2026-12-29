import { isAppleTimingField } from './AppleTimingFields.js';
import { isRateLimitFailureReason } from '../http/limiting/RateLimitCounter.js';

const SAFE_STRING_PATTERN = /^[A-Za-z0-9 ._:/()-]+$/;
const SAFE_MESSAGE_PATTERN = /^[A-Za-z0-9 .,;:'()/-]+$/;

const allowedMetadataNames = new Set([
  'attemptCount',
  'deliveryCount',
  'durationMs',
  'stage',
  'pool',
  'requestId',
  'diagnosticCoverage',
  'pendingStages',
  'droppedStages',
  'processWindowCpuMs',
  'processWindowEventLoopUtilization',
  'afterRequestEnd',
  'timingMeasured',
  'failureFamily',
  'transportReason',
  'transportPhase',
  'rateLimitFailureReason',
  'environment',
  'errorCode',
  'errorType',
  'eventId',
  'eventType',
  'hasSignedTransactionInfo',
  'hasTransactionId',
  'jobId',
  'jobRecordId',
  'jobType',
  'purchaseRecordId',
  'retryDelayMs',
  'mappingProductCode',
  'method',
  'operation',
  'outcome',
  'planCode',
  'productCode',
  'productId',
  'provider',
  'retryable',
  'route',
  'service',
  'status',
  'statusCode',
  'subscriberKey',
  'traceId',
  'type',
  'usageEventId',
  'verificationStatus',
  'workerName'
]);

const safeOperationalErrorCodes = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'purchase_not_found',
  'publisher_configuration_error',
  'publisher_auth_request_failed',
  'publisher_auth_unavailable',
  'publisher_network_error',
  'publisher_invalid_response',
  'publisher_invalid_pagination',
  'google_play_operation_busy',
  'google_play_disabled',
  'google_play_purchase_voided',
  'test_purchase_not_authorized'
]);

const safeJobTypes = new Set([
  'rate-limits.cleanup', 'account-deletion.sweep', 'account-deletion.recover',
  'provider-events.sweep', 'provider-events.recover', 'review-access.expire',
  'review-access.finalize-expiry', 'review-access.finalize-revocation',
  'subscription-action.recover', 'refund.recover', 'checkout.create.recover',
  'reconciliation.run', 'checkout-maintenance.mark-expired', 'usage.reservations.expire',
  'usage.outbox.export', 'product-events.deliver', 'google-play.rtdn.process',
  'apple.reconcile', 'apple.subscription-status', 'google-play.finalize', 'google-play.reconcile', 'google-play.voided-purchases'
]);

export function safeErrorMetadata(error: unknown): { errorType: string; errorCode: string } {
  const errorType = error instanceof Error && SAFE_STRING_PATTERN.test(error.name)
    ? error.name.slice(0, 80)
    : 'UnknownError';
  const candidate = error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : '';
  return {
    errorType,
    errorCode: safeOperationalErrorCodes.has(candidate) || /^publisher_http_[45][0-9]{2}$/.test(candidate)
      ? candidate : 'operation_failed'
  };
}

export function sanitizeLogMessage(message: unknown): string {
  if (typeof message !== 'string') return 'Billing application event.';
  const normalized = message.trim();
  if (!normalized || normalized.length > 180 || !SAFE_MESSAGE_PATTERN.test(normalized)) {
    return 'Billing application event.';
  }
  return normalized;
}

export function sanitizeLogMetadata(meta?: Record<string, unknown>): Record<string, string | number | boolean> {
  const safe: Record<string, string | number | boolean> = {};
  if (!meta) return safe;

  for (const name of metadataNames(meta)) {
    if (isAppleTimingField(name)) {
      const duration = metadataValue(meta, name);
      if (typeof duration === 'number' && Number.isSafeInteger(duration) && duration >= 0 && duration <= 3600000)
        safe[name] = duration;
      continue;
    }
    if (!allowedMetadataNames.has(name)) continue;
    const value = metadataValue(meta, name);
    if (name === 'jobRecordId' || name === 'purchaseRecordId' || name === 'retryDelayMs') {
      const minimum = name === 'retryDelayMs' ? 0 : 1;
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum) safe[name] = value;
      continue;
    }
    if (name === 'jobType') {
      if (typeof value === 'string' && safeJobTypes.has(value)) safe[name] = value;
      continue;
    }
    if (name === 'rateLimitFailureReason') {
      if (isRateLimitFailureReason(value)) safe[name] = value;
      continue;
    }
    if (name === 'transportReason' || name === 'transportPhase') {
      if (typeof value === 'string' && (name === 'transportReason'
        ? ['io-inactivity', 'socket-error', 'remote-end', 'server-error'].includes(value)
        : ['initializing', 'leased'].includes(value))) safe[name] = value;
      continue;
    }
    if (typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) {
      safe[name] = value;
      continue;
    }
    if (typeof value !== 'string') continue;
    const normalized = value.trim();
    if (normalized && normalized.length <= 160 && !normalized.includes('://') && SAFE_STRING_PATTERN.test(normalized)) {
      safe[name] = normalized;
    }
  }
  return safe;
}

function metadataNames(meta: Record<string, unknown>): string[] {
  try {
    return Object.keys(meta);
  } catch {
    return [];
  }
}

function metadataValue(meta: Record<string, unknown>, name: string): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(meta, name);
    return descriptor && 'value' in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}
