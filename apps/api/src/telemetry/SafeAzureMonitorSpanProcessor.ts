import type { Context } from '@opentelemetry/api';
import type { Attributes } from '@opentelemetry/api';
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-base';

const allowedAttributeNames = new Set([
  'az.namespace',
  'db.system',
  'db.system.name',
  'error.type',
  'http.method',
  'http.request.method',
  'http.response.status_code',
  'http.route',
  'http.status_code',
  'network.protocol.name',
  'network.protocol.version',
  'peer.service',
  'rpc.grpc.status_code',
  'rpc.method',
  'rpc.service',
  'rpc.system',
  'service.name',
  'service.version'
]);

const allowedEventAttributeNames = new Set([
  'exception.type'
]);

function retainAllowedAttributes(attributes: Attributes, allowedNames: ReadonlySet<string>): void {
  for (const name of Object.keys(attributes)) {
    if (!allowedNames.has(name.toLowerCase())) {
      delete attributes[name];
    }
  }
}

export function sanitizeSpan(span: ReadableSpan): void {
  retainAllowedAttributes(span.attributes, allowedAttributeNames);

  const mutableStatus = span.status as { message?: string };
  delete mutableStatus.message;

  for (const event of span.events) {
    if (!event.attributes) continue;
    retainAllowedAttributes(event.attributes, allowedEventAttributeNames);
  }

  for (const link of span.links) {
    if (link.attributes) {
      retainAllowedAttributes(link.attributes, new Set<string>());
    }
  }
}

export class SafeAzureMonitorSpanProcessor implements SpanProcessor {
  onStart(_span: Span, _parentContext: Context): void {}

  onEnd(span: ReadableSpan): void {
    sanitizeSpan(span);
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
}
