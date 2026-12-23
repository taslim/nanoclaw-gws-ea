import { describe, vi } from 'vitest';

vi.mock('../../config.js', async () => (await import('./testing/purchase-mocks.js')).mockedConfig());
vi.mock('../../container-runner.js', async () => (await import('./testing/purchase-mocks.js')).mockedContainerRunner());
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn(async () => true) }));

import { itDoesNotTakeForAnOrder, purchaseTestChrome } from './testing/purchase-checkout.js';

describe.skipIf(!purchaseTestChrome)('a page that has not taken the order', () => {
  itDoesNotTakeForAnOrder([
    ['a slot lost to someone else', '', '<p>Sorry, this table has been booked by another guest.</p>'],
    ['a step that is ready for payment', '', '<h1>You’re all set to pay</h1>'],
    [
      'a notice beside a decline and a payment',
      '',
      '<p>Your booking is confirmed</p><p>Your card was declined</p><p>Payment received</p>',
    ],
    ['a step that still asks for payment', '', '<h1>You’re all set. Please pay in full.</h1>'],
  ]);
});
