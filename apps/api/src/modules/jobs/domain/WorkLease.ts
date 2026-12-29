export interface WorkLease {
  token: string;
  owner: string;
  expiresAt: Date;
}

export interface LeaseOptions {
  durationMs: number;
  renewalMs: number;
}

export class LeaseLostError extends Error {
  constructor() { super('Work ownership was lost.'); this.name = 'LeaseLostError'; }
}
