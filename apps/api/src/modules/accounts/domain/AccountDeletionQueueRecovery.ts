export interface AccountDeletionQueueRecovery {
  recoverDue(limit: number): Promise<number>;
}
