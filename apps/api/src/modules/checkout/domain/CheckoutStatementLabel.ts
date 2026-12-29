/** Optional presentation metadata must not prevent an otherwise valid checkout. */
export class CheckoutStatementLabel {
  static fromMetadata(metadata: unknown): string | undefined {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;

    const label = (metadata as Record<string, unknown>).paymentStatementLabel;
    return this.validated(label);
  }

  static validated(label: unknown): string | undefined {
    // Reserve ten characters for the merchant prefix and two for Stripe's separator.
    if (typeof label !== 'string' || !/^(?=.*[A-Z])[A-Z0-9 ]{1,10}$/.test(label)) return undefined;
    return label.trim() === label ? label : undefined;
  }
}
