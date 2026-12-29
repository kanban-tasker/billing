export const IncludedCreditRolloverPolicyVersion = 1;

export interface IncludedCreditRolloverMetadata {
  includedCreditRollover: true;
  includedCreditRolloverPolicyVersion: number;
}

export function includedCreditRolloverMetadata(enabled: boolean): Record<string, unknown> {
  return enabled
    ? {
        includedCreditRollover: true,
        includedCreditRolloverPolicyVersion: IncludedCreditRolloverPolicyVersion
      }
    : {};
}

export function isIncludedCreditRolloverEnabled(metadata: Record<string, unknown> | null | undefined): boolean {
  return metadata?.includedCreditRollover === true &&
    Number(metadata.includedCreditRolloverPolicyVersion ?? 0) >= IncludedCreditRolloverPolicyVersion;
}
