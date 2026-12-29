export const DefaultProviderEnvironment = 'default';

export interface SubscriptionCreditSourceIdentityInput {
  provider: string;
  providerEnvironment?: string | null | undefined;
  providerSubscriptionId: string;
}

export interface SubscriptionCreditGrantIdentityInput extends SubscriptionCreditSourceIdentityInput {
  sourceProvider: string | null;
  sourceId: string | null;
  metadata?: Record<string, unknown> | null | undefined;
}

export type SubscriptionCreditGrantClassification =
  | 'canonical'
  | 'legacy'
  | 'ambiguous_legacy'
  | 'different_subscription';

export function normalizeProviderEnvironment(value: string | null | undefined): string {
  const normalized = value?.trim();
  return normalized ? normalized : DefaultProviderEnvironment;
}

export function subscriptionCreditSourcePrefix(input: SubscriptionCreditSourceIdentityInput): string {
  return `${input.provider}:${normalizeProviderEnvironment(input.providerEnvironment)}:${input.providerSubscriptionId}:`;
}

export function subscriptionCreditSourceId(
  input: SubscriptionCreditSourceIdentityInput & { periodKey: string }
): string {
  return `${subscriptionCreditSourcePrefix(input)}${input.periodKey}`;
}

export function classifySubscriptionCreditGrant(
  input: SubscriptionCreditGrantIdentityInput
): SubscriptionCreditGrantClassification {
  if (input.sourceProvider !== input.provider || !input.sourceId) return 'different_subscription';
  if (input.sourceId.startsWith(subscriptionCreditSourcePrefix(input))) return 'canonical';

  const legacyPrefix = `${input.provider}:${input.providerSubscriptionId}:`;
  if (!input.sourceId.startsWith(legacyPrefix)) return 'different_subscription';

  const activeEnvironment = normalizeProviderEnvironment(input.providerEnvironment);
  if (activeEnvironment === DefaultProviderEnvironment) return 'legacy';

  const metadataEnvironment = providerEnvironmentFromMetadata(input.metadata);
  return metadataEnvironment === activeEnvironment ? 'legacy' : 'ambiguous_legacy';
}

export function belongsToSubscription(input: SubscriptionCreditGrantIdentityInput): boolean {
  const classification = classifySubscriptionCreditGrant(input);
  return classification === 'canonical' || classification === 'legacy';
}

function providerEnvironmentFromMetadata(metadata: Record<string, unknown> | null | undefined): string | null {
  const value = metadata?.providerEnvironment;
  return typeof value === 'string' ? normalizeProviderEnvironment(value) : null;
}
