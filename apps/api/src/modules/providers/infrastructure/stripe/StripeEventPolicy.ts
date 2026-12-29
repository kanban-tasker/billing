export class StripeEventPolicy {
  static handles(eventType: string): boolean {
    return [
      'customer.subscription.created',
      'customer.subscription.updated',
      'customer.subscription.deleted',
      'checkout.session.completed',
      'checkout.session.expired',
      'invoice.payment_failed',
      'invoice.payment_succeeded',
      'invoice.finalization_failed',
      'charge.refunded'
    ].includes(eventType) || eventType.startsWith('refund.') || eventType.startsWith('charge.dispute.');
  }

  static localRecordExpectation(eventType: string): 'required' | 'not_ingested' {
    if (this.handles(eventType)) return 'required';

    // These signals duplicate checkout/invoice state and have no Billing ingestion handler.
    // New or otherwise unknown types remain actionable until explicitly reviewed here.
    return [
      'charge.succeeded',
      'charge.updated',
      'payment_intent.created',
      'payment_intent.succeeded'
    ].includes(eventType) ? 'not_ingested' : 'required';
  }
}
