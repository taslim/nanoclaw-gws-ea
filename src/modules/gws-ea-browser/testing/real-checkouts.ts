/**
 * Checkout shapes copied from a live ticketing checkout that failed, served by the open-web fixture. A venue's
 * event page holds the ticketing site's checkout in a modal frame; the checkout's card entry is a hosted card
 * popup preloaded hidden at the end of the checkout's body, from a card site outside every processor list,
 * revealed by a `show` class. Its fields format and mask as they type, and Pay stays disabled until each passes
 * and the card number saw real key input. Paying tokenizes in the popup, tears it down and rebuilds it hidden,
 * and the checkout places the order and shows the result on the same page.
 */
import type { OpenWebRoute } from '../open-web-native-fixture.js';

export const REAL_CHECKOUT = {
  event: 'https://lanternhall.example/events/autumn-lights',
  checkout: 'https://tickets.ticketloop.example/checkout-external',
  placeOrder: 'https://tickets.ticketloop.example/api/orders/place',
  challenge: 'https://tickets.ticketloop.example/cdn-cgi/challenge-platform/h/g/jsd/oneshot/fixture',
  cardForm: 'https://cardsecure.example/accept/v3/payment-form',
  tokenize: 'https://api.cardsecure.example/xml/v1/request.api',
  telemetry: 'https://m.stripe.com/6',
} as const;

const CHECKOUT_ORIGIN = new URL(REAL_CHECKOUT.checkout).origin;
const CARD_ORIGIN = new URL(REAL_CHECKOUT.cardForm).origin;

const page = (title: string, style: string, body: string, script: string): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>${style}</style></head><body>${body}<script>${script}</script></body></html>`;

const QUESTIONS = [
  'Is there step-free access to the hall and the lantern garden?',
  'Can I bring a folding chair or a blanket for the lawn?',
  'What happens if it rains on the night of the walk?',
  'Are children under five admitted free, and do they need a ticket?',
  'Is there a cloakroom, and does it take large bags?',
  'Where is the nearest car park, and does it stay open late?',
  'Can I change the name on my ticket after I buy it?',
  'Do tickets include the hot drinks stall in the courtyard?',
];

/** The venue's own page: long enough that the whole look is over budget, with a sticky header and a toast. */
function eventPage(): string {
  const faq = Array.from({ length: 48 }, (_, index) => {
    const question = QUESTIONS[index % QUESTIONS.length];
    return `<details open><summary>${question} (${index + 1})</summary><p>Answer ${index + 1}: the lantern walk follows the river path from the north gate to the old boathouse, and stewards along the route can point you to seating, step-free paths, first aid and the shuttle stop. Gates open thirty minutes before each timed entry.</p></details>`;
  }).join('');
  return page(
    'Autumn Lights at Lantern Hall',
    `body{margin:0;font:16px sans-serif}
header{position:sticky;top:0;height:48px;background:#20232a;color:#fff;z-index:10}
header a{color:#fff;margin-right:12px}
#checkout-modal{position:fixed;inset:0;z-index:1000;background:rgba(0,0,0,.6)}
#checkout-modal iframe{position:absolute;left:5%;top:4%;width:90%;height:92%;border:0;background:#fff}
#viewers{position:fixed;right:12px;bottom:12px;z-index:2000;width:220px;padding:8px;background:#ffd}`,
    `<header><a href="/">Lantern Hall</a><a href="/whats-on">What's on</a><a href="/visit">Visit</a></header>
<main><h1>Autumn Lights</h1><p>A lantern walk along the river with music in the courtyard.</p>
<button id="get-tickets">Get tickets</button><section aria-label="Questions">${faq}</section></main>
<div id="checkout-modal"><iframe title="Checkout" src="${REAL_CHECKOUT.checkout}?eid=autumn-lights"></iframe></div>
<div id="viewers" role="status">14 people are looking at this event</div>`,
    '',
  );
}

/** The ticketing site's checkout, over budget alone, with its card popup preloaded hidden at the end of its body. */
function checkoutPage(): string {
  const tiers = Array.from(
    { length: 36 },
    (_, index) =>
      `<li><label><input type="radio" name="tier" value="t${index}"${index === 0 ? ' checked' : ''}> Timed entry ${String(16 + Math.floor(index / 6)).padStart(2, '0')}:${String((index % 6) * 10).padStart(2, '0')}, general admission, includes a lantern and a hot drink</label></li>`,
  ).join('');
  const terms = Array.from(
    { length: 30 },
    (_, index) =>
      `<p>Condition ${index + 1}: tickets are valid for the timed entry shown, are non-refundable except where the event is cancelled, and may be transferred to another named guest up to two hours before entry.</p>`,
  ).join('');
  return page(
    'Checkout',
    `body{margin:0;font:15px sans-serif;padding:16px}
#AcceptUIBackground{visibility:hidden;position:fixed;inset:0;z-index:999998;background:rgba(0,0,0,.4)}
#AcceptUIContainer{visibility:hidden;position:fixed;top:40px;left:50%;margin-left:-210px;width:420px;height:560px;z-index:999999}
#AcceptUIBackground.show,#AcceptUIContainer.show{visibility:visible}
#AcceptUIContainer iframe{width:100%;height:100%;border:0;background:#fff}`,
    `<div role="dialog" aria-label="Checkout"><h2>Checkout</h2><p id="countdown">Time left 9:59</p>
<button id="summary-toggle" aria-expanded="false">Show order summary</button>
<div id="summary" hidden><p>2 × Timed entry, general admission</p><p>Fees $6.50</p><p>Total $84.50</p></div>
<form id="attendee"><fieldset><legend>Choose an entry time</legend><ul>${tiers}</ul></fieldset>
<label>First name <input name="first" autocomplete="given-name"></label>
<label>Last name <input name="last" autocomplete="family-name"></label>
<label>Email <input name="email" type="email" autocomplete="email"></label></form>
<section aria-label="Terms">${terms}</section>
<h3>Payment</h3><button id="enter-card" type="button">Enter card details</button>
<p id="status" role="status"></p></div>
<div id="AcceptUIBackground"></div><div id="AcceptUIContainer"></div>`,
    `const container = document.getElementById('AcceptUIContainer');
const background = document.getElementById('AcceptUIBackground');
const build = () => {
  container.replaceChildren();
  const frame = document.createElement('iframe');
  frame.title = 'Payment details';
  frame.src = ${JSON.stringify(`${REAL_CHECKOUT.cardForm}?total=84.50`)};
  container.append(frame);
};
const teardown = () => {
  container.classList.remove('show');
  background.classList.remove('show');
  build();
};
build();
document.getElementById('enter-card').addEventListener('click', () => {
  container.classList.add('show');
  background.classList.add('show');
});
document.getElementById('summary-toggle').addEventListener('click', (event) => {
  const summary = document.getElementById('summary');
  summary.hidden = !summary.hidden;
  event.currentTarget.setAttribute('aria-expanded', String(!summary.hidden));
  event.currentTarget.textContent = summary.hidden ? 'Show order summary' : 'Hide order summary';
});
let left = 599;
setInterval(() => {
  left = Math.max(0, left - 1);
  document.getElementById('countdown').textContent = 'Time left ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0');
}, 1000);
const post = (url, body) => fetch(url, { method: 'POST', mode: 'no-cors', body }).catch(() => undefined);
setInterval(() => post(${JSON.stringify(REAL_CHECKOUT.telemetry)}, 'muid=fixture&event=heartbeat'), 2000);
post(${JSON.stringify(REAL_CHECKOUT.challenge)}, 'cf_chl=fixture');
addEventListener('message', async (event) => {
  if (event.origin !== ${JSON.stringify(CARD_ORIGIN)} || !event.data || event.data.source !== 'cardsecure') return;
  teardown();
  const status = document.getElementById('status');
  if (event.data.type === 'cancel') return;
  if (event.data.type !== 'response') {
    status.textContent = 'There was a problem submitting your order';
    return;
  }
  const placed = await fetch(${JSON.stringify(REAL_CHECKOUT.placeOrder)}, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(event.data.opaqueData),
  }).then((response) => response.json()).catch(() => undefined);
  status.textContent = placed && placed.order
    ? 'Thanks for your order! Order #' + placed.order
    : 'There was a problem submitting your order';
});`,
  );
}

/** The hosted card popup: formats and masks as it types, and enables Pay only for a valid card typed by keys. */
function cardFormPage(): string {
  return page(
    'Payment details',
    `body{margin:0;font:15px sans-serif;padding:16px}label{display:block;margin:8px 0}`,
    `<h2>Payment details</h2><p id="amount"></p>
<form id="card" novalidate>
<label>Card Number <input id="cardNumber" type="tel" inputmode="numeric" maxlength="19" autocomplete="cc-number" placeholder="Card Number"></label>
<label>Expiration <input id="expiryDate" type="tel" inputmode="numeric" maxlength="5" autocomplete="cc-exp" placeholder="MM/YY"></label>
<label>CVV <input id="cardCode" type="tel" inputmode="numeric" maxlength="4" autocomplete="cc-csc" placeholder="CVV"></label>
<label>First Name <input id="firstName" autocomplete="cc-given-name"></label>
<label>Last Name <input id="lastName" autocomplete="cc-family-name"></label>
<label>ZIP Code <input id="zip" type="tel" inputmode="numeric" maxlength="5" autocomplete="postal-code"></label>
<button id="payButton" type="submit" disabled>Pay</button> <button id="cancel" type="button">Cancel</button>
</form>`,
    `const total = new URLSearchParams(location.search).get('total');
document.getElementById('amount').textContent = total ? 'Amount $' + total : '';
const field = (id) => document.getElementById(id);
const digits = (value) => value.replace(/\\D/g, '');
const luhn = (number) => {
  let sum = 0;
  for (let index = 0; index < number.length; index++) {
    let digit = Number(number[number.length - 1 - index]);
    if (index % 2) digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2;
    sum += digit;
  }
  return number.length >= 13 && number.length <= 19 && sum % 10 === 0;
};
// The card number trusts only input a key press preceded, as card scripts that watch interaction do.
let keyed = false;
let synthetic = false;
field('cardNumber').addEventListener('keydown', () => { keyed = true; });
field('cardNumber').addEventListener('input', (event) => {
  if (!keyed) synthetic = true;
  keyed = false;
  const value = digits(event.target.value).slice(0, 16);
  event.target.value = value.replace(/(\\d{4})(?=\\d)/g, '$1 ');
  if (!value) synthetic = false;
  check();
});
field('expiryDate').addEventListener('input', (event) => {
  let value = digits(event.target.value).slice(0, 4);
  if (value.length === 1 && Number(value) > 1) value = '0' + value;
  const deleting = (event.inputType || '').startsWith('delete');
  event.target.value = value.length > 2 || (value.length === 2 && !deleting) ? value.slice(0, 2) + '/' + value.slice(2) : value;
  if (value.length === 4) field('cardCode').focus();
  check();
});
field('cardCode').addEventListener('keydown', (event) => {
  if (event.key.length === 1 && !/\\d/.test(event.key)) event.preventDefault();
});
for (const id of ['cardCode', 'firstName', 'lastName', 'zip']) field(id).addEventListener('input', () => check());
const expiryValid = (value) => {
  const match = /^(\\d{2})\\/(\\d{2})$/.exec(value);
  if (!match) return false;
  const month = Number(match[1]);
  const year = 2000 + Number(match[2]);
  const now = new Date();
  return month >= 1 && month <= 12 && (year > now.getFullYear() || (year === now.getFullYear() && month >= now.getMonth() + 1));
};
const check = () => {
  field('payButton').disabled = !(
    !synthetic &&
    luhn(digits(field('cardNumber').value)) &&
    expiryValid(field('expiryDate').value) &&
    /^\\d{3,4}$/.test(field('cardCode').value) &&
    field('firstName').value.trim() &&
    field('lastName').value.trim() &&
    /^\\d{5}$/.test(field('zip').value)
  );
};
const answer = (message) => parent.postMessage({ source: 'cardsecure', ...message }, ${JSON.stringify(CHECKOUT_ORIGIN)});
field('cancel').addEventListener('click', () => answer({ type: 'cancel' }));
field('card').addEventListener('submit', async (event) => {
  event.preventDefault();
  field('payButton').disabled = true;
  const request = {
    securePaymentContainerRequest: {
      data: {
        token: {
          cardNumber: digits(field('cardNumber').value),
          expirationDate: field('expiryDate').value,
          cardCode: field('cardCode').value,
        },
      },
    },
  };
  const tokenized = await fetch(${JSON.stringify(REAL_CHECKOUT.tokenize)}, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: JSON.stringify(request),
  }).then((response) => response.json()).catch(() => undefined);
  answer(
    tokenized && tokenized.messages && tokenized.messages.resultCode === 'Ok'
      ? { type: 'response', opaqueData: tokenized.opaqueData }
      : { type: 'error' },
  );
});`,
  );
}

export function realCheckoutPages(): Record<string, OpenWebRoute> {
  return {
    [REAL_CHECKOUT.event]: eventPage(),
    [REAL_CHECKOUT.checkout]: checkoutPage(),
    [REAL_CHECKOUT.cardForm]: cardFormPage(),
    [REAL_CHECKOUT.tokenize]: () => ({
      headers: { 'content-type': 'application/json', 'access-control-allow-origin': CARD_ORIGIN },
      body: JSON.stringify({
        opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'fixture-opaque-nonce' },
        messages: { resultCode: 'Ok' },
      }),
    }),
    [REAL_CHECKOUT.placeOrder]: () => ({
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ order: 'TL-20481' }),
    }),
    [REAL_CHECKOUT.telemetry]: () => ({ status: 204 }),
    [REAL_CHECKOUT.challenge]: () => ({ status: 204 }),
  };
}
