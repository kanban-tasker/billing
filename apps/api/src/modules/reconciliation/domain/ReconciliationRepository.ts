import type { ReconciliationItemDto, ReconciliationRunDto } from '@billing/types';

export interface ReconciliationCompletionInput {
  checkedCount: number;
  driftCount: number;
  repairedCount: number;
  metadata?: {
    notIngestedProviderEvents: {
      count: number;
      byEventType: Record<string, number>;
    };
  } | undefined;
}

export interface ReconciliationRepository {
  createRun(input: { provider: string; repair: boolean }): Promise<ReconciliationRunDto>;
  addItem(input: {
    runId: number;
    provider: string;
    resourceType: string;
    providerResourceId: string;
    localResourceId?: string | null | undefined;
    driftType: string;
    actionTaken?: string | undefined;
    before?: unknown;
    after?: unknown;
  }): Promise<ReconciliationItemDto>;
  completeRun(id: number, input: ReconciliationCompletionInput): Promise<ReconciliationRunDto>;
  failRun(id: number, error: unknown): Promise<ReconciliationRunDto>;
  listRuns(): Promise<ReconciliationRunDto[]>;
  listItems(runId: number): Promise<ReconciliationItemDto[]>;
  localExists(provider: string, resourceType: string, providerResourceId: string): Promise<string | null>;
}
