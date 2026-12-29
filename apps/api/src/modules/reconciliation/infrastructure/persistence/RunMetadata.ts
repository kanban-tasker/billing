import { parseJson, stringifyJson } from '../../../../db/knex.js';

// Only a scheduled, running comparison carries this exact object. The queue
// checks the actual lease under lock. Never copy a token into run history.
export function runningMetadata(job?: { id: number; attempts: number }): string {
  return stringifyJson(job ? { _scheduledAttempt: { jobRecordId: job.id, attempt: job.attempts } } : {});
}

export function publicRunMetadata(raw: unknown): Record<string, unknown> {
  const data = { ...parseJson<Record<string, unknown>>(raw, {}) };
  delete data._scheduledAttempt;
  return data;
}
