import { describe, vi } from 'vitest';

vi.mock('../../config.js', async () => (await import('./testing/purchase-mocks.js')).mockedConfig());
vi.mock('../../container-runner.js', async () => (await import('./testing/purchase-mocks.js')).mockedContainerRunner());
vi.mock('../../request-wake.js', () => ({ requestWake: vi.fn(async () => true) }));

import { itDoesNotTakeForAnOrder, purchaseTestChrome } from './testing/purchase-checkout.js';

describe.skipIf(!purchaseTestChrome)('a notice about something other than this order', () => {
  itDoesNotTakeForAnOrder([
    ['thanks for something other than the order', '', '<p>Thank you for reviewing your order</p>'],
    ['thanks for choosing the service', '', '<p>Thank you for choosing our booking service</p>'],
    ['an older booking on an account page', '', '<h3>Recent orders</h3><p>Your booking is confirmed</p>'],
    [
      'an older notice that outlives another one',
      '<p>Your booking is confirmed</p><p>Your visit is booked</p>',
      '<p>Your visit is booked</p>',
    ],
  ]);
});
