export interface AccountUpsertInput {
  productCode: string;
  accountId: string;
  accountType: string;
  email?: string | undefined;
  displayName?: string | undefined;
}
