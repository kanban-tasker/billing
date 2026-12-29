export interface ProviderEventRecoveryHandlers {
  enabledProviders(): string[];
  process(provider: string, id: number): Promise<void>;
}
