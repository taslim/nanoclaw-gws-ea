import { describe, expect, it } from 'vitest';

import { confirmationEvidence, confirmationReferences, showsCharge } from './confirmation.js';

const PAGE = 'https://shop.example/orders/thanks?token=secret#top';
const lines = (...text: string[]): string => text.join('\n');
const order = (data: Record<string, unknown>): string => JSON.stringify({ '@context': 'https://schema.org', ...data });

describe('the confirmation reader', () => {
  it('pairs explicit order wording with a processing order reference that appears only in JSON-LD', () => {
    const text = 'Thank you for your order!';
    const sources = [
      order({ '@type': 'Order', orderNumber: 'ORD123', orderStatus: 'https://schema.org/OrderProcessing' }),
    ];
    expect(confirmationReferences(text, sources, 'order')).toEqual(['ORD123']);
    expect(confirmationEvidence(PAGE, text, sources, 'order')).toMatchObject({ reference: 'ORD123', structured: true });
    expect(confirmationEvidence(PAGE, 'Payment successful', sources, 'order')).toBeUndefined();
    for (const status of [
      'OrderPaymentDue',
      'OrderCancelled',
      'OrderReturned',
      'https://other.example/OrderProcessing',
    ]) {
      expect(
        confirmationEvidence(
          PAGE,
          text,
          [order({ '@type': 'Order', orderNumber: 'ORD123', orderStatus: status })],
          'order',
        ),
      ).toBeUndefined();
    }
  });

  it.each(["You're all set", 'You’re confirmed', 'You are all set'])('does not turn "%s" into an order', (phrase) => {
    const text = lines('Payment successful', phrase, 'Confirmation #PAY123', 'Complete order');
    expect(confirmationEvidence(PAGE, text, [], 'order')).toBeUndefined();
    expect(confirmationEvidence(PAGE, text, [], 'charge')?.reference).toBe('PAY123');
  });

  it.each([
    undefined,
    'OrderPaymentDue',
    'OrderCancelled',
    'OrderReturned',
    'OrderProcessing',
    'https://other.example/OrderDelivered',
  ])('keeps a structured order with status %s in the baseline but out of placement', (orderStatus) => {
    const sources = [order({ '@type': 'Order', orderNumber: 'PAY123', orderStatus })];
    expect(confirmationReferences('', sources, 'baseline')).toEqual(['PAY123']);
    expect(confirmationEvidence(PAGE, 'Payment successful', sources, 'order')).toBeUndefined();
    expect(confirmationEvidence(PAGE, 'Payment successful', sources, 'charge')?.reference).toBe('PAY123');
  });

  it('accepts explicit fulfillment and confirmed reservations without inferring placement from a pending record', () => {
    const pending = order({ '@type': 'Order', orderNumber: 'DUE123', orderStatus: 'OrderPaymentDue' });
    const reservation = (reservationStatus: string) =>
      order({ '@type': 'HotelReservation', reservationStatus, reservationId: 'RES123' });
    expect(confirmationEvidence(PAGE, '', [reservation('ReservationPending')], 'order')).toBeUndefined();
    expect(confirmationReferences('', [reservation('ReservationConfirmed')], 'order')).toEqual(['RES123']);
    for (const orderStatus of ['OrderDelivered', 'https://schema.org/OrderInTransit', 'OrderPickupAvailable']) {
      const placed = order({ '@type': 'Order', orderNumber: 'ORD123', orderStatus });
      expect(confirmationReferences('', [pending, placed], 'order')).toEqual(['ORD123']);
    }
  });

  it('distinguishes a processor receipt from a confirmed order on the same page', () => {
    const text = lines('Thank you!', 'Receipt #PAY-123', 'Complete order');
    expect(confirmationEvidence(PAGE, text, [], 'order')).toBeUndefined();
    expect(confirmationEvidence(PAGE, text, [], 'charge')).toMatchObject({ reference: 'PAY-123' });
    expect(
      confirmationEvidence(PAGE, lines('Thank you for your order!', 'Receipt #PAY-123', 'Order #A-1234'), [], 'order'),
    ).toMatchObject({ reference: 'A-1234' });
  });

  it('reads a thank-you page with an order number and a charged total, leaving out the address query', () => {
    const evidence = confirmationEvidence(
      PAGE,
      lines(
        'Thank you for your order!',
        'Order number: SO-48213',
        'Order total\t$42.00',
        'Charged to Visa ending in 4242.',
      ),
      [],
    );
    expect(evidence).toEqual({
      source: 'https://shop.example/orders/thanks',
      reference: 'SO-48213',
      charged: { amountMinor: 4200, currency: 'USD' },
      structured: false,
    });
    expect(evidence && showsCharge(evidence)).toBe(true);
  });

  it('keeps payment evidence separate from order evidence', () => {
    const incomplete = lines('Payment successful', 'Confirmation number PAY123', 'Complete your shipping details');
    expect(confirmationEvidence(PAGE, incomplete, [], 'order')).toBeUndefined();
    expect(confirmationEvidence(PAGE, incomplete, [], 'charge')).toMatchObject({ reference: 'PAY123' });
    expect(confirmationEvidence(PAGE, lines('Thank you!', 'Confirmation #PAY123'), [], 'order')).toBeUndefined();
    expect(confirmationEvidence(PAGE, lines('Booking confirmed', 'Confirmation #BK555'), [], 'order')).toMatchObject({
      reference: 'BK555',
    });
    expect(
      confirmationEvidence(PAGE, lines('Thank you for your booking!', 'Booking reference: AS-204'), [], 'order'),
    ).toMatchObject({
      reference: 'AS-204',
    });
    const text = lines('Payment successful', 'Transaction ID: PAY-123', 'Complete order');
    expect(confirmationEvidence(PAGE, text, [])).toMatchObject({ reference: 'PAY-123' });
    expect(confirmationEvidence(PAGE, text, [], 'order')).toBeUndefined();
    expect(confirmationEvidence(PAGE, text + '\nThank you for your payment', [], 'order')).toBeUndefined();
    for (const thanks of ['Thank you for your payment', 'Thanks for the payment', 'Thank you for paying']) {
      const paymentOnly = lines(thanks, 'Reference #PAY-123', 'Complete order');
      expect(confirmationEvidence(PAGE, paymentOnly, [], 'order')).toBeUndefined();
      expect(confirmationEvidence(PAGE, paymentOnly, [], 'charge')).toMatchObject({ reference: 'PAY-123' });
    }
    expect(confirmationEvidence(PAGE, 'Payment confirmation #PAY-123', [], 'order')).toBeUndefined();
    expect(confirmationEvidence(PAGE, text + '\nOrder confirmed\nOrder #EVT-123', [], 'order')).toMatchObject({
      reference: 'EVT-123',
    });
  });

  it('takes an amount alone on the line after a short label, and the largest of several charges', () => {
    expect(
      confirmationEvidence(
        PAGE,
        lines(
          'Booking confirmed',
          'Reservation #R-2041',
          'Deposit',
          '$25.00',
          'Total',
          '$1,240.50',
          'Subtotal $9,999.00',
        ),
        [],
      ),
    ).toMatchObject({ reference: 'R-2041', charged: { amountMinor: 124050, currency: 'USD' } });
    expect(confirmationEvidence(PAGE, lines('Thank you', 'Order 4711-22', 'You paid 42,00 €'), [])).toMatchObject({
      charged: { amountMinor: 4200, currency: 'EUR' },
    });
  });

  it('raises no charge for a waitlist number or a $0.00 registration', () => {
    const waitlist = confirmationEvidence(
      PAGE,
      lines("You're on the waitlist", 'Confirmation #W123', "We'll text you when your table is ready."),
      [],
    );
    expect(waitlist).toMatchObject({ reference: 'W123' });
    expect(waitlist?.charged).toBeUndefined();
    const free = confirmationEvidence(
      PAGE,
      lines('Registration confirmed', 'Confirmation number EV-2026-118', 'Total: $0.00'),
      [],
    );
    expect(free).toMatchObject({ reference: 'EV-2026-118', charged: { amountMinor: 0 } });
    for (const evidence of [waitlist, free]) expect(evidence && showsCharge(evidence)).toBe(false);
  });

  it('reads nothing without a labelled number, or a number without thank-you or confirmation wording', () => {
    expect(confirmationEvidence(PAGE, lines('Thank you for visiting', 'Total $42.00'), [])).toBeUndefined();
    expect(confirmationEvidence(PAGE, lines('Track your parcel', 'Order 4711-22', 'Total $42.00'), [])).toBeUndefined();
    // A word after the label is no number.
    expect(confirmationEvidence(PAGE, lines('Thank you', 'Your order is on its way'), [])).toBeUndefined();
  });

  it('reads schema.org Order and Reservation data, which stands for the wording and the number', () => {
    expect(
      confirmationEvidence(PAGE, 'Your receipt', [
        order({ '@type': 'Order', orderNumber: 'A-1009', priceCurrency: 'USD', price: '18.50' }),
      ]),
    ).toEqual({
      source: 'https://shop.example/orders/thanks',
      reference: 'A-1009',
      charged: { amountMinor: 1850, currency: 'USD' },
      structured: true,
    });
    expect(
      confirmationEvidence(PAGE, '', [
        'not json',
        order({
          '@graph': [
            {
              '@type': 'FoodEstablishmentReservation',
              reservationNumber: 'TBL-77',
              totalPrice: { '@type': 'PriceSpecification', price: 0, priceCurrency: 'USD' },
            },
          ],
        }),
      ]),
    ).toMatchObject({ reference: 'TBL-77', charged: { amountMinor: 0 }, structured: true });
    // Other structured data says nothing of an order.
    expect(confirmationEvidence(PAGE, '', [order({ '@type': 'Product', price: '42.00' })])).toBeUndefined();
  });
});
