// Synthetic values in the wire shapes of Chowdeck's prepare_checkout and Link CLI's payment-methods_list.
// Keep these independent of the readers. A changed producer must be reviewed alongside the expected card.
export function chowdeckExample(expiresAt = '2030-01-01T12:05:00.000Z') {
  return {
    status: 'success',
    message: 'Checkout prepared',
    data: {
      checkout_id: 'checkout_' + 'x'.repeat(64),
      expires_at: expiresAt,
      quote: {
        currency: 'NGN',
        vendor_id: 34,
        address_id: 12,
        class: 'delivery',
        containers: '[]',
        items: [
          {
            item_id: 17,
            type: 'meal',
            quantity: 2,
            pack_id: 8,
            menu_group_id: null,
            price_per_quantity: 350000,
            name: 'Jollof rice',
          },
        ],
        destination: { pretty_name: '1 Example Road, Lagos', street: '1 Example Road', city: 'Lagos' },
        summary: 'A provider summary that should not be repeated.',
        customer_vendor_note: '',
        customer_delivery_note: '',
        amounts: {
          items: 700000,
          delivery: 100000,
          service: 25000,
          small_order: 0,
          containers: 0,
          bags: 0,
          safety: 0,
          tip: 50000,
          promo_discount: 25000,
          item_discount: 0,
          voucher: 0,
          total: 850000,
        },
        fingerprint: 'a'.repeat(64),
      },
      payment: { type: 'card', id: 19, label: 'Visa debit card ending with 1234', split_payment_with_wallet: false },
    },
  };
}

export function chowdeckArgs(body: ReturnType<typeof chowdeckExample>) {
  return { checkout_id: body.data.checkout_id, fingerprint: body.data.quote.fingerprint, confirmed: true };
}

export function structuredResult(body: Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(body) }], structuredContent: body, isError: false };
}

export const linkMethodsExample = [
  {
    id: 'method_1',
    type: 'CARD',
    is_default: false,
    name: 'Personal card',
    capabilities: { agentic_payments: { eligible: true, ineligibility_reasons: [] } },
    card_details: { brand: 'Visa', last4: '0123' },
  },
];
