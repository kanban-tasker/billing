/** A provider-neutral export failure; replay keeps the original usage identity. */
export class UsageExportError extends Error {
  constructor(
    public readonly retryable: boolean,
    public readonly retryAfterMs = 0
  ) {
    super(retryable ? 'Usage export requires retry.' : 'Usage export requires operator attention.');
    this.name = 'UsageExportError';
  }
}
