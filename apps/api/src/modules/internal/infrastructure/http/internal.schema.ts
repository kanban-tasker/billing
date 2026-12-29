import { z } from 'zod';

export const checkoutRequestSchema = z.object({
  accountId: z.string().min(1),
  accountType: z.enum(['user', 'team', 'organization', 'workspace']),
  email: z.string().email().optional(),
  displayName: z.string().optional(),
  planCode: z.string().min(1),
  provider: z.enum(['stripe', 'paypal', 'apple', 'google_play']).optional(),
  priceVariantCode: z.string().trim().toLowerCase().min(1).max(120).regex(/^[a-z0-9_]+$/).optional(),
  currency: z.string().trim().toLowerCase().length(3).regex(/^[a-z]{3}$/).optional(),
  idempotencyKey: z.string().trim().min(1).max(255).optional(),
  successUrl: z.string().url(),
  cancelUrl: z.string().url()
});

export const portalRequestSchema = z.object({
  accountId: z.string().min(1),
  accountType: z.enum(['user', 'team', 'organization', 'workspace']).default('user'),
  provider: z.enum(['stripe', 'paypal', 'apple', 'google_play']).optional(),
  returnUrl: z.string().url()
});

export const accountContactRequestSchema = z.object({
  accountId: z.string().min(1),
  accountType: z.enum(['user', 'team', 'organization', 'workspace']).default('user'),
  email: z.string().email().optional(),
  displayName: z.string().trim().max(220).optional()
}).refine((value) => value.email !== undefined || value.displayName !== undefined, {
  message: 'email or displayName is required.'
});

export const accountDeletionRequestSchema = z.object({
  accountId: z.string().min(1),
  accountType: z.enum(['user', 'team', 'organization', 'workspace']).default('user'),
  reason: z.string().trim().max(240).optional(),
  requestedBy: z.string().trim().max(240).optional()
});

export const finalizeCheckoutRequestSchema = z.object({
  provider: z.enum(['stripe', 'paypal']),
  providerSessionId: z.string().min(1),
  accountId: z.string().min(1).optional(),
  accountType: z.enum(['user', 'team', 'organization', 'workspace']).optional()
});

export const appleTransactionVerifySchema = z.object({
  recoverSubscription: z.boolean().optional(),
  applyMissedPurchase: z.boolean().optional(),
  accountId: z.string().min(1),
  accountType: z.enum(['user', 'team', 'organization', 'workspace']),
  email: z.string().email().optional(),
  displayName: z.string().optional(),
  signedTransactionInfo: z.string().min(1).optional(),
  transactionId: z.string().min(1).optional()
}).refine((value) => Boolean(value.signedTransactionInfo || value.transactionId), {
  message: 'signedTransactionInfo or transactionId is required.'
}).refine(value => !value.applyMissedPurchase || (Boolean(value.signedTransactionInfo) && !value.recoverSubscription), {
  message: 'Applying a missed purchase requires a signed transaction and a distinct command.'
});

export const appleSubscriptionResolutionSchema = z.object({
  accountId: z.string().min(1),
  signedTransactionInfo: z.string().min(1).max(65536)
});

export const applePurchaseContextSchema = z.object({
  accountId: z.string().min(1),
  accountType: z.enum(['user', 'team', 'organization', 'workspace'])
});

export const googlePlayPurchaseContextSchema = z.object({
  accountId: z.string().min(1),
  accountType: z.enum(['user', 'team', 'organization', 'workspace'])
});

export const googlePlayPurchaseVerifySchema = googlePlayPurchaseContextSchema.extend({
  email: z.string().email().optional(),
  displayName: z.string().trim().max(240).optional(),
  purchaseToken: z.string().min(1).max(5000),
  productId: z.string().trim().min(1).max(240).regex(/^[A-Za-z0-9._-]+$/),
  productType: z.enum(['subscription', 'one_time'])
});
