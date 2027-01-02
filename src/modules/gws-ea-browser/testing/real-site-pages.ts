/**
 * Pages built the way airline, ticket, seat, hotel and sign-in sites build theirs, each from a control that once
 * stopped an errand. Keep the awkward markup: it is what they are for.
 */
const html = (title: string, body: string, script = ''): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}${script ? `<script>${script}</script>` : ''}</body></html>`;

const VISUALLY_HIDDEN =
  'position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0,0,0,0);border:0';
const LABEL_BOX = 'display:inline-block;padding:12px 24px;border:1px solid #333;margin:8px';

export const REAL_SITE_PAGES: Readonly<Record<string, string>> = {
  '/flights': html(
    'Find flights',
    `<h1>Find flights</h1>
<div role="region" aria-label="Cookies" style="position:fixed;bottom:0;left:0;right:0;background:#fff;border:1px solid">
  <p>We use cookies.</p><button type="button" onclick="this.parentElement.remove()">Accept all</button></div>
<form method="get" action="/results">
  <input style="${VISUALLY_HIDDEN}" type="radio" name="trip" id="round" value="round" checked><label for="round" style="${LABEL_BOX}">Round trip</label>
  <input style="${VISUALLY_HIDDEN}" type="radio" name="trip" id="oneway" value="oneway"><label for="oneway" style="${LABEL_BOX}">One way</label>
  <p><label>From <input id="from" name="from" role="combobox" aria-expanded="false" aria-controls="places" autocomplete="off"></label></p>
  <ul id="places" role="listbox" hidden><li role="option" id="los">Lagos LOS</li></ul>
  <p><label>Passengers <select name="pax"><option>1 adult</option><option>2 adults</option></select></label></p>
  <button>Search flights</button>
</form>`,
    `const from = document.getElementById('from'), places = document.getElementById('places');
from.addEventListener('input', () => { places.hidden = false; from.setAttribute('aria-expanded', 'true'); });
from.addEventListener('keydown', (event) => {
  if (event.key === 'ArrowDown') from.setAttribute('aria-activedescendant', 'los');
  if (event.key === 'Enter' && from.getAttribute('aria-activedescendant')) {
    from.value = 'LOS'; places.hidden = true;
    from.setAttribute('aria-expanded', 'false'); from.removeAttribute('aria-activedescendant');
  }
});`,
  ),
  '/results': html(
    'Choose your fare',
    `<h1>Choose your fare</h1>
<div role="button" tabindex="0" onclick="document.getElementById('picked').textContent = this.textContent">Main Cabin from $184</div>
<a href="javascript:void(0)" role="button" onclick="document.getElementById('picked').textContent = this.textContent">Comfort from $241</a>
<p id="picked"></p>`,
  ),
  /** The site opens the list and highlights an option, and never handles Enter itself. */
  '/airport-unhandled': html(
    'Airport',
    `<form method="get" action="/results"><label>Airport <input name="q" role="combobox" aria-expanded="true" aria-activedescendant="o1"></label>
<ul role="listbox"><li role="option" id="o1" aria-selected="true">Abuja ABV</li></ul><button>Search</button></form>`,
  ),
  '/search': html(
    'Search',
    `<form method="get" action="/results"><label>Search <input name="q" role="combobox" aria-expanded="true"></label>
<ul role="listbox"><li role="option">jazz</li></ul><button>Search</button></form>`,
  ),
  '/tickets': html(
    'Ticket options',
    `<h1>Ticket options</h1><form method="get" action="/review">
<fieldset><legend>Ticket protection</legend>
  <label style="${LABEL_BOX};position:relative"><input type="radio" name="insurance" value="yes" style="opacity:0;width:0;height:0"><span>Yes, protect my purchase for $14.00 and accept <a href="/terms">the insurer's terms</a></span></label>
  <label style="${LABEL_BOX};position:relative"><input type="radio" name="insurance" value="no" style="opacity:0;width:0;height:0"><span>No, do not protect my $71.25 purchase</span></label>
</fieldset>
<label style="${LABEL_BOX};position:relative"><input type="checkbox" name="agree" style="position:absolute;left:10px;top:12px;width:16px;height:16px;margin:0"><span style="position:absolute;left:8px;top:10px;width:20px;height:20px;background:#fff;border:1px solid"></span><span style="margin-left:24px"><a href="/terms" style="display:inline-block;width:160px">Terms of purchase</a> agreed</span></label>
<button>Next</button></form>`,
  ),
  '/review': html('Review your order', '<h1>Review your order</h1><button type="button">Pay $71.25</button>'),
  '/terms': html('Terms', '<h1>Terms</h1>'),
  '/seats': html(
    'Choose your seat',
    `<h1>Choose your seat</h1>
<div style="position:relative;display:inline-block"><input type="radio" id="window" name="seat" style="position:absolute;left:8px;top:8px;width:1px;height:1px;opacity:0">
  <label for="window" style="position:relative;z-index:2;display:inline-block;padding:12px 24px;background:#fff">Window seat</label></div>
<div style="position:relative;display:inline-block"><input type="radio" id="trap" name="seat" aria-label="Aisle seat" style="position:absolute;left:8px;top:8px;width:1px;height:1px;opacity:0">
  <button type="button" onclick="window.bought = true" style="position:relative;z-index:2;padding:0;border:0"><label for="trap" style="display:inline-block;padding:12px 24px">Aisle seat</label></button></div>
<div style="height:900px"></div>
<section id="host"><button type="button" onclick="this.textContent = 'Section 104 chosen'">Section 104</button></section><div style="height:200px"></div>
<footer style="position:fixed;left:0;right:0;bottom:0;height:120px;background:#eee">2 tickets</footer>`,
    `document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<div><slot></slot></div>';`,
  ),
  '/newsletter-over-seats': html(
    'Choose your seat',
    `<input type="radio" id="s" style="${VISUALLY_HIDDEN}"><label for="s" style="${LABEL_BOX}">Balcony</label>
<div role="dialog" aria-label="Newsletter" style="position:fixed;inset:0;background:#fff"><button type="button" onclick="this.parentElement.remove()">No thanks</button></div>`,
  ),
  '/waiver': html(
    'Waiver',
    `<h1>Waiver</h1><input type="checkbox" id="w" aria-label="I read the waiver" style="${VISUALLY_HIDDEN}"><label for="w" style="display:inline-block"><button type="button" onclick="window.bought = true" style="display:block;padding:12px 24px">Read the waiver</button></label>
<input type="radio" id="full" aria-label="Morning session" disabled style="${VISUALLY_HIDDEN}"><label for="full" style="${LABEL_BOX}">Morning session, full</label>`,
  ),
  '/hotel': html(
    'Hotel',
    `<h1>Harbour House</h1>${['Check in Add dates', 'Check out Add dates', 'Book now', 'Reserve seats', 'Subscribe']
      .map(
        (words) => `<div role="button" tabindex="0" onclick="(window.pressed ??= []).push('${words}')">${words}</div>`,
      )
      .join('')}
<form onsubmit="event.preventDefault(); window.pressed = ['Complete reservation']"><p>Table for 2, no charge</p><button>Complete reservation</button></form>`,
  ),
  '/code': html(
    'Enter your code',
    `<form onsubmit="event.preventDefault()"><h1>Enter the code we texted you</h1>
${[1, 2, 3, 4].map((n) => `<input aria-label="Digit ${n}" maxlength="1" inputmode="numeric" autocomplete="one-time-code">`).join('')}
<label>PIN <input type="password" inputmode="numeric" maxlength="4" id="pin"></label>
<label>Password <input type="password" autocomplete="current-password"></label>
<label>Choose a password <input type="password"></label><input type="password" placeholder="Repeat password">
<p>Code for 4 guests on 8 January, table 12</p></form>`,
  ),
  '/booking': html(
    'Your booking',
    '<h1>Dinner for 2 on January 14 at 8:30 PM</h1><p>Deposit $48.20, table 12</p><button type="button">Change to 8:45 PM</button>',
  ),
  '/card': html(
    'Card',
    `<form><label>Card: security code <input autocomplete="cc-csc" value="123"></label><label>Expiry month <input autocomplete="cc-exp-month" value="08"></label>
<label>Expiry year <input autocomplete="cc-exp-year" placeholder="YYYY" value="2027"></label><p>Suite 123, arriving 08 August 2027</p></form>`,
  ),
  '/card-by-name': html(
    'Card',
    `<form method="get" action="/results"><label>Card number <input autocomplete="cc-number"></label><label>Expiry <input name="expiry" autocomplete="cc-exp" value="0127"></label>
<label>PIN <input type="password" value="2041"></label><label>Code (expires in 10 minutes) <input autocomplete="one-time-code" value="482913"></label>
<label>Coupon <input name="coupon"></label><p>Flight 0127, gate 2041, ref 482913</p><input type="image" alt="Place order"><button>Apply coupon</button></form>`,
  ),
};
