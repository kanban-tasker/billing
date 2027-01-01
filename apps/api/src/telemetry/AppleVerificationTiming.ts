import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import type { LoggerService } from '../logging/LoggerService.js';
import { appleTimingFields, isAppleTimingField, type AppleTimingField } from './AppleTimingFields.js';

type Scope = { phase: AppleTimingField; start: number; durations: Partial<Record<AppleTimingField, number>> };
const active = new AsyncLocalStorage<Scope>();

function readTime(): number {
  try { return performance.now(); }
  catch { return Number.NaN; }
}

function collect(scope: Scope, end: number): void {
  const elapsed = end - scope.start;
  const total = (scope.durations[scope.phase] ?? 0) + elapsed;
  if (Number.isFinite(total) && elapsed >= 0 && total <= 3600000) scope.durations[scope.phase] = total;
}

// These markers delimit consecutive awaits. A callback outside verification
// (e.g. a provider notification) should neither create a scope nor emit timing.
export function applePhase(next: AppleTimingField): void {
  const scope = active.getStore();
  if (!scope || !isAppleTimingField(next)) return;
  const now = readTime();
  collect(scope, now);
  scope.phase = next;
  scope.start = now;
}

export async function timeAppleVerification<T>(
  logger: LoggerService, first: 'appleAdmissionMs' | 'appleProofMs', work: () => Promise<T>
): Promise<T> {
  // The mutation endpoint owns receipt admission and completion. A direct
  // verification has no receipt. Emit exactly once for either endpoint.
  if (first === 'appleProofMs' && active.getStore()?.phase === 'appleAdmissionMs') {
    applePhase(first);
    try { return await work(); }
    finally { applePhase('appleReceiptMs'); }
  }
  const start = readTime();
  if (!Number.isFinite(start)) return work();
  const scope: Scope = { phase: first, start, durations: {} };
  let outcome = 'failed';
  try {
    const result = await active.run(scope, work);
    outcome = 'success';
    return result;
  } finally {
    try {
      const end = performance.now();
      collect(scope, end);
      const metadata: Record<string, number> = {};
      for (const phase of appleTimingFields) {
        const value = scope.durations[phase];
        if (value !== undefined) metadata[phase] = Math.round(value);
      }
      logger.info('billing.apple-verification', { outcome, durationMs: Math.round(end - start), ...metadata });
    } catch {
      // An exporter failure must never replace the outcome of a purchase.
    }
  }
}
