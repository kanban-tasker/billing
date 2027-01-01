import { expect } from 'chai';
import { StripeEventPolicy } from '../../../../../../src/modules/providers/infrastructure/stripe/StripeEventPolicy.js';

const handledTypes = [
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'checkout.session.completed',
  'checkout.session.expired',
  'invoice.payment_failed',
  'invoice.payment_succeeded',
  'invoice.finalization_failed',
  'charge.refunded',
  'refund.created',
  'refund.updated',
  'refund.failed',
  'charge.dispute.created',
  'charge.dispute.updated',
  'charge.dispute.closed'
];
const notIngestedTypes = [
  'customer.created', 'customer.updated',
  'charge.succeeded', 'charge.updated', 'payment_intent.created', 'payment_intent.succeeded'
];

describe('StripeEventPolicy', () => {
  describe('handles', () => {
    for (const eventType of handledTypes) {
      it(`preserves the existing ${eventType} handler`, () => {
        expect(StripeEventPolicy.handles(eventType)).to.equal(true);
      });
    }

    for (const eventType of [...notIngestedTypes, 'future.event', 'payment_intent.payment_failed']) {
      it(`does not invent an ingestion handler for ${eventType}`, () => {
        expect(StripeEventPolicy.handles(eventType)).to.equal(false);
      });
    }
  });

  describe('localRecordExpectation', () => {
    for (const eventType of handledTypes) {
      it(`requires ${eventType} regardless of endpoint subscriptions`, () => {
        expect(StripeEventPolicy.localRecordExpectation(eventType)).to.equal('required');
      });
    }

    for (const eventType of notIngestedTypes) {
      it(`classifies only the reviewed unhandled ${eventType} as not ingested`, () => {
        expect(StripeEventPolicy.localRecordExpectation(eventType)).to.equal('not_ingested');
      });
    }

    for (const eventType of [
      'customer.deleted', 'customer.future', 'future.event', 'payment_intent.payment_failed', 'charge.failed', ''
    ]) {
      it(`keeps unknown/unreviewed event type ${eventType} actionable`, () => {
        expect(StripeEventPolicy.localRecordExpectation(eventType)).to.equal('required');
      });
    }
  });
});
