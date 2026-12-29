export class UsageSummaryTransitionError extends Error {
  constructor() {
    super('Billing usage summary could not be read as a coherent snapshot.');
    this.name = 'UsageSummaryTransitionError';
  }
}
