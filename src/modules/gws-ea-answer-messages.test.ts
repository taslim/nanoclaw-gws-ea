/**
 * Every GWS-EA answer that pairs a `message` with other fields is reviewed:
 * an agent reads a tool answer's `message` alone, so data it needs
 * must be rendered there, unless the fields beyond it are for the host's own
 * callers or the whole object is the agent's text. A new answer, or a new
 * field on one, fails here until it is reviewed and listed.
 *
 * Found statically, with the TypeScript compiler, across the non-test,
 * non-fixture sources under `src/modules/gws-ea-*`.
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const MODULES = path.resolve(import.meta.dirname);

type Review =
  /** The fields' data is written into `message` in words. */
  | { readonly kind: 'rendered'; readonly reason: string }
  /** The fields serve host code, or echo the agent's own input; `message` says all the agent needs. */
  | { readonly kind: 'host-only'; readonly reason: string }
  /** The whole object is the agent's text (a notice's JSON), so every field reaches it. */
  | { readonly kind: 'read-whole'; readonly reason: string };

/**
 * Each answer by `<file> <enclosing name>: <other fields>`, its file under
 * `src/modules`, its other fields sorted, a spread written `...name`.
 */
const REVIEWED: Readonly<Record<string, Review>> = {
  'gws-ea-meetings/days.ts days: count, path': {
    kind: 'rendered',
    reason: 'the export message gives its session inbox path and folded event count',
  },
  'gws-ea-meetings/principal-events.ts finishWrite: ...base': {
    kind: 'host-only',
    reason:
      'the calendar and event ids and input dates are receipt identifiers; the outcome and findings are fully rendered in message',
  },
  'gws-ea-meetings/week/checker.ts add: day, eventKeys, facts, key, kind': {
    kind: 'host-only',
    reason: 'raw checker facts stay on the host and must pass through presentFinding before reaching a model',
  },
  'gws-ea-whereabouts/gaps.ts gaps: kind': {
    kind: 'host-only',
    reason: 'the gap kind serves host matching; message states the complete whereabouts gap',
  },
  'gws-ea-whereabouts/gaps.ts gaps: kind, sourceEventId': {
    kind: 'host-only',
    reason: 'the source event id ties the gap to host evidence; message states the complete gap',
  },

  'gws-ea-connections/actions.ts refusal: code': {
    kind: 'host-only',
    reason:
      'the response frame keeps its transport error code; the error message tells main what was refused and what to do',
  },
  'gws-ea-connections/device-sign-in.ts parseLine: type': {
    kind: 'host-only',
    reason:
      "a parsed line of link-cli's sign-in output for the host's own sign-in loop; no agent reads it, and the page shows its own wording",
  },
  'gws-ea-connections/held-card.ts unwrapEnvelope: ...envVal': {
    kind: 'read-whole',
    reason:
      'unwraps a third-party app JSON envelope for card rendering; every field of the resulting record is distilled onto the approval card',
  },
  'gws-ea-connections/link-payment-provider.ts resolveLaunchStatus: available, reason': {
    kind: 'host-only',
    reason: 'host-only payment provider availability result read by payment-orchestrator; no agent reads it directly',
  },
  'gws-ea-connections/relay-actions.ts errorFrame: code': {
    kind: 'host-only',
    reason:
      'the response frame keeps its transport error code; the error message explains why the relay request was refused or failed',
  },
  'gws-ea-connections/web/page.ts operatorMessage: status': {
    kind: 'host-only',
    reason: 'the HTTP status serves the page response; the principal reads only the constant message',
  },
  'gws-ea-connections/web/page.ts storeFailure: status': {
    kind: 'host-only',
    reason: 'the HTTP status serves the page response; the principal reads only the constant message',
  },
  'gws-ea-meetings/booking.ts answerRequest: code': {
    kind: 'host-only',
    reason: 'the response frame keeps its transport error code; the rendered error message explains the refusal',
  },
  'gws-ea-meetings/booking.ts shapingFacts: meeting_lengths, people': {
    kind: 'rendered',
    reason:
      'the message states every permitted participant relationship, record flag, history count or unknown result, and recorded meeting length',
  },
  'gws-ea-meetings/booking.ts freeTime: meeting_lengths, people, windows, windows_not_listed': {
    kind: 'rendered',
    reason:
      'the message lists the free windows, local zones and locality, fit notes, omitted window count and permitted participant/length facts',
  },
  "gws-ea-meetings/booking.ts finishRequest: ...(row.action === 'change' ? { move: 'change' } : {}), ...outcome.result, meeting_lengths, organizer, people":
    {
      kind: 'rendered',
      reason:
        'the resulting booking message includes current permitted participant and length facts, principal organizer ownership and whether the move changes the booking; base outcome fields are reviewed separately',
    },
  'gws-ea-meetings/booking.ts changedOutcome: booking': {
    kind: 'host-only',
    reason: 'the booking id is the request input; the refusal gives the current time and the ask-main step',
  },
  'gws-ea-meetings/booking.ts removedOutcome: booking': {
    kind: 'host-only',
    reason: 'the host retains the event identity; the refusal explains removal and asks main before another time',
  },
  'gws-ea-meetings/booking.ts unknownOutcome: booking': {
    kind: 'host-only',
    reason: 'the host retains the event identity for main; the message tells the agent to wait for main',
  },
  'gws-ea-meetings/booking.ts absentOutcome: booking': {
    kind: 'host-only',
    reason: 'the host retains the event identity; the refusal says nothing was booked and main hears the same',
  },
  "gws-ea-meetings/booking.ts successOutcome: ...(row.action === 'cancel' ? {} : { start: iso(span.start), end: iso(span.end) }), booking":
    {
      kind: 'rendered',
      reason:
        'the message gives the resulting time and conference, supplies a new booking id on book, and confirms cancellation; other booking ids echo the request',
    },
  'gws-ea-meetings/booking.ts check: booking, end, start': {
    kind: 'rendered',
    reason: 'the no-change message gives the current time and conference; the booking id is the request input',
  },
  'gws-ea-meetings/booking.ts resumePending: code': {
    kind: 'host-only',
    reason: 'the response frame keeps its transport error code; the rendered error message explains the refusal',
  },

  'gws-ea-artifacts/sharing.ts failure: code': {
    kind: 'host-only',
    reason:
      'the native ResponseFrame error message fully explains the refusal; code classifies it for host/transport handling',
  },
  'gws-ea-artifacts/sharing.ts storedFrame: code': {
    kind: 'host-only',
    reason:
      'the replayed native ResponseFrame retains the complete error message and its host/transport classification',
  },
  'gws-ea-chat-agents/docs.ts answer: file, url': {
    kind: 'rendered',
    reason: 'the message gives the created document id and its URL',
  },
  'gws-ea-chat-agents/docs.ts answer: file': {
    kind: 'host-only',
    reason: "the document id is the agent's own input; the message confirms the edit",
  },
  'gws-ea-chat-agents/docs.ts share: file, shared': {
    kind: 'host-only',
    reason:
      "the file is the agent's input; the host retains its checked recipient receipt and the message confirms access for the current members",
  },
  'gws-ea-chats/bridge.ts handoff: chat': {
    kind: 'host-only',
    reason: "the chat id is main's own input; the message confirms the handoff",
  },
  'gws-ea-chats/bridge.ts handoff: created_at, id, matter_id, messaging_group_id': {
    kind: 'host-only',
    reason: 'the durable handoff record written to the central store, not a tool answer',
  },
  'gws-ea-chats/bridge.ts admission: chat': {
    kind: 'host-only',
    reason: "the chat id is main's input; the message confirms admission",
  },
  'gws-ea-chats/bridge.ts decline: chat': {
    kind: 'host-only',
    reason: "the chat id is main's input; the message confirms the decline",
  },
  'gws-ea-chats/bridge.ts leave: chat': {
    kind: 'host-only',
    reason: "the chat id is main's input; the message confirms departure",
  },
  'gws-ea-chats/expect.ts expectReply: until': {
    kind: 'host-only',
    reason: 'the host maintains the expectation deadline; the message confirms the next answer will reach this chat',
  },
  'gws-ea-chats/outreach.ts reachOut: created_at, id, matter_id, messaging_group_id': {
    kind: 'host-only',
    reason: 'the stored first-contact handoff record, not a tool answer',
  },
  'gws-ea-chats/remind.ts remind: at, reminder': {
    kind: 'host-only',
    reason:
      "the time is the agent's input and the task id serves the host's move recovery; the message confirms the reminder",
  },
  'gws-ea-whatsapp/adapter.ts report: at': {
    kind: 'host-only',
    reason: 'a persisted transport error for the operator, not an agent answer',
  },
  'gws-ea-whatsapp/adapter.ts connect: at': {
    kind: 'host-only',
    reason: 'a persisted logout error for the operator, not an agent answer',
  },
  'gws-ea-browser/authority.ts notifyPurchaseWaiters: job, site, type': {
    kind: 'read-whole',
    reason: 'a browser notice: its JSON is the chat text the browser reads',
  },
  'gws-ea-browser/errand-cockpit-session.ts evictPriorController: type': {
    kind: 'host-only',
    reason: 'a WebSocket eviction frame for the principal browser cockpit UI, not a tool answer',
  },
  'gws-ea-browser/errand-cockpit-session.ts handleClientMessage: code, type': {
    kind: 'host-only',
    reason: 'a WebSocket UI error frame for the principal browser cockpit, not a tool answer',
  },
  'gws-ea-browser/errand-cockpit-session.ts recheckClick: code, type': {
    kind: 'host-only',
    reason: 'a WebSocket UI toast frame for stale clicks in the principal browser cockpit, not a tool answer',
  },
  'gws-ea-browser/errands.ts validateBrowserErrandMandate: ok': {
    kind: 'host-only',
    reason: 'an internal mandate-validation result consumed by host handlers; message explains the violation',
  },
  'gws-ea-browser/errands.ts validateDelegatorPrivilege: code, ok': {
    kind: 'host-only',
    reason: 'an internal delegator-privilege result consumed by host handlers; message explains the denial',
  },
  'gws-ea-browser/errands.ts createErrand: code, ok': {
    kind: 'host-only',
    reason: 'an internal coordinator result consumed by host handlers; message explains why errand creation failed',
  },
  'gws-ea-browser/errands.ts amendMandate: code, ok': {
    kind: 'host-only',
    reason: 'an internal coordinator result consumed by host handlers; message explains why mandate amendment failed',
  },
  'gws-ea-browser/errands.ts cancelErrand: code, ok': {
    kind: 'host-only',
    reason: 'an internal coordinator result consumed by host handlers; message explains why cancellation failed',
  },
  'gws-ea-browser/vendor/modal-state.ts toPublicModalState: defaultValue, dialogType, id, kind, openedAt': {
    kind: 'host-only',
    reason: 'host modal-state view where message is the browser dialog prompt text, not a tool answer',
  },
  'gws-ea-browser/vendor/modal-state.ts (module): defaultValue, dialog, dialogType, id, kind, openedAt': {
    kind: 'host-only',
    reason: 'internal modal-state record where message is the browser dialog prompt text, not a tool answer',
  },
  'gws-ea-browser/consent-approval.ts notifyConsentOutcome: job, site, status, stop_id, type, wording': {
    kind: 'read-whole',
    reason: 'a browser notice: its JSON is the chat text the browser reads',
  },
  'gws-ea-browser/takeover-approval.ts notifyTakeoverOutcome: job, site, status, stop_id, type': {
    kind: 'read-whole',
    reason: 'a browser notice: its JSON is the chat text the browser reads',
  },
  'gws-ea-browser/takeover-session.ts sendToast: code, type': {
    kind: 'host-only',
    reason: 'a WebSocket UI toast frame for the principal page; never a tool answer, and the principal reads message',
  },
  'gws-ea-browser/incidents.ts notifyIncident: kind': {
    kind: 'host-only',
    reason: 'the log line written while nobody can be told yet',
  },
  'gws-ea-browser/purchase-outcome.ts recordPurchaseOutcome: recorded, status, thread': {
    kind: 'rendered',
    reason:
      "the possible duplicate's alarm says what was recorded first and what to do; the thread is the recorder's own input",
  },
  'gws-ea-browser/notices.ts notifyUnconfirmedPurchase: kind': {
    kind: 'host-only',
    reason: 'the log line written while nobody can be told yet',
  },
  'gws-ea-browser/payment-orchestrator.ts startPaymentIntent: repeat_safe, status': {
    kind: 'rendered',
    reason: 'the repeated checkout change is written into the message returned to the browser',
  },
  'gws-ea-browser/payment-orchestrator.ts pollExternalPaymentIntentsOnce: provider, repeat_safe, resolution, site, status':
    {
      kind: 'read-whole',
      reason: 'a browser payment notice: its JSON is the chat text the browser reads',
    },
  'gws-ea-browser/purchase-wording.ts checkoutChanging: reason, repeat_safe, status': {
    kind: 'rendered',
    reason: 'the change the host read is written into the sentence',
  },
  'gws-ea-browser/purchase-wording.ts told: repeat_safe, safe_to_rebuild': {
    kind: 'read-whole',
    reason: 'spread into the purchase-outcome notice, whose JSON is the chat text the browser reads',
  },
  'gws-ea-browser/queue.ts wakeWaiters: job, type': {
    kind: 'read-whole',
    reason: 'a browser notice: its JSON is the chat text the browser reads',
  },
  'gws-ea-browser/queue.ts frame: ...(diagnostics && diagnostics.events.length ? { metadata: { diagnostics } } : {}), code':
    {
      kind: 'rendered',
      reason:
        'the runner appends the code and safe diagnostics as JSON to the refusal text when metadata exists; otherwise the code serves the host',
    },
  'gws-ea-browser/watch-wording.ts termsOverBounds: exposure, max_total, reason, status': {
    kind: 'rendered',
    reason: 'the exposure, the maximum and the terms as the host read them are written into the sentence',
  },
  'gws-ea-inbox/receipt-forward.ts executeReceiptForward: code, ok': {
    kind: 'host-only',
    reason: 'internal receipt-forward execution result consumed by host callers; message explains the failure',
  },
  'gws-ea-inbox/receipt-forward.ts forwardPrivateReceiptToPrincipal: code, ok': {
    kind: 'host-only',
    reason: 'internal receipt-forward error result consumed by delivery action handlers; message states the refusal',
  },
  'gws-ea-inbox/receipt-forward.ts forwardPrivateReceiptToPrincipal: code, ok, principalEmails': {
    kind: 'host-only',
    reason:
      'internal receipt-forward disambiguation result whose host handler renders principalEmails into the tool message',
  },
  'gws-ea-chat/adapter.ts notification: eventTime, eventType, space, subscription, targetResource': {
    kind: 'host-only',
    reason: 'a Google Chat event for the Chat SDK; `message` is the Chat message, not an answer',
  },
  'gws-ea-chat/adapter.ts readMessageIn: space': {
    kind: 'host-only',
    reason: 'a Chat message and its space for the Chat SDK, not an answer',
  },
  'gws-ea-chat/adapter.ts dispatch: adapter, added, emoji, messageId, raw, rawEmoji, reactedAt, reactionName, threadId, user':
    { kind: 'host-only', reason: 'a reaction event for the Chat SDK, not an answer' },
  'gws-ea-chat/health.ts chatHealthError: at, kind': {
    kind: 'host-only',
    reason: "the Chat transport's health record for the operator",
  },
  'gws-ea-chat/hydrate.ts createChatHydrator: displayName, reaction, space': {
    kind: 'host-only',
    reason: "the hydrator's methods, one named message",
  },
  'gws-ea-chat/pubsub-pull.ts dispatch: event': {
    kind: 'host-only',
    reason: 'a pulled Pub/Sub message and its decoded event, not an answer',
  },
  'gws-ea-chat/subscription.ts error: code': {
    kind: 'host-only',
    reason: "Google's error status, read by host code",
  },
  'gws-ea-external-email/bridge.ts admit: bookingCalendar, context, files, matter, target': {
    kind: 'host-only',
    reason: "a handoff's parts on their way to external-email's inbound row, not an answer",
  },
  'gws-ea-external-email/bridge.ts handOver: thread_key': {
    kind: 'host-only',
    reason: 'the message already names the thread key',
  },
  'gws-ea-external-email/bridge.ts PRINCIPAL_SOURCES: main, written': {
    kind: 'host-only',
    reason: 'a table keyed by where an address came from, one source named message',
  },
  'gws-ea-inbox/gmail-api.ts labelsAdded: labelIds': {
    kind: 'host-only',
    reason: "a Gmail history entry read by host code; `message` is Gmail's message reference",
  },
  'gws-ea-inbox/outbound.ts toPrincipal: thread_key': {
    kind: 'host-only',
    reason: "the thread key is the agent's own input",
  },
  'gws-ea-inbox/outbound.ts inThread: thread_key': {
    kind: 'host-only',
    reason: "the thread key is the agent's own input",
  },
  'gws-ea-meetings/calendar-facts.ts findConflicts: conflicts, conflicts_not_listed': {
    kind: 'rendered',
    reason: 'one line per conflict in words, then how many more are not listed; the fields serve browser watches',
  },
  'gws-ea-meetings/calendar-facts.ts peopleStats: events, people, people_not_listed, since': {
    kind: 'rendered',
    reason: 'the summary line, then one line per person, then how many more are not listed',
  },
  'gws-ea-meetings/principal-events.ts answered: calendar, event, guests': {
    kind: 'rendered',
    reason: 'the message names the guests and the event as Google now shows them',
  },
  'gws-ea-meetings/principal-events.ts answered: calendar, event, response': {
    kind: 'rendered',
    reason: "the message says the principal's answer as Google now shows it",
  },
  'gws-ea-privacy/index.ts requestRemovalCard: id, status': {
    kind: 'host-only',
    reason: "the value id is main's own input, and the message words the status",
  },
  'gws-ea-profile/index.ts requestAddAddressCard: email, status': {
    kind: 'host-only',
    reason: "the address is main's own input, and the message words the status",
  },
  'gws-ea-profile/index.ts setPrincipalProfile: ...answer': {
    kind: 'host-only',
    reason: "the saved name and time zone are main's own input, and the message says what changed",
  },
};

/** The name a node sits under: its function, method, variable, or the property holding its function. */
function enclosingName(node: ts.Node): string {
  for (let at: ts.Node | undefined = node.parent; at !== undefined; at = at.parent) {
    if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) && at.name !== undefined) return at.name.getText();
    if (ts.isVariableDeclaration(at) && ts.isIdentifier(at.name)) return at.name.text;
    if (
      ts.isPropertyAssignment(at) &&
      (ts.isArrowFunction(at.initializer) || ts.isFunctionExpression(at.initializer))
    ) {
      return at.name.getText();
    }
  }
  return '(module)';
}

/** Every object literal in `text` that pairs `message` with other fields, by its review key. */
function answersIn(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isObjectLiteralExpression(node)) {
      const fields = node.properties.map((property) =>
        ts.isSpreadAssignment(property) ? `...${property.expression.getText()}` : (property.name?.getText() ?? '?'),
      );
      if (fields.includes('message') && fields.length > 1) {
        const others = fields.filter((field) => field !== 'message').sort();
        found.push(`${file} ${enclosingName(node)}: ${others.join(', ')}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The non-test, non-fixture sources of every GWS-EA module, relative to `src/modules`. */
function moduleSources(): string[] {
  const sources: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(path.join(MODULES, dir), { withFileTypes: true })) {
      const relative = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'testing') walk(relative);
      } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.includes('fixture')) {
        sources.push(relative);
      }
    }
  };
  for (const entry of fs.readdirSync(MODULES, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith('gws-ea-')) walk(entry.name);
  }
  return sources;
}

/** The answers found that the review does not list. */
function unreviewed(found: readonly string[]): string[] {
  return found.filter((key) => !Object.hasOwn(REVIEWED, key));
}

describe('GWS-EA answers with a message and other fields', () => {
  const found = new Set(
    moduleSources().flatMap((file) => answersIn(file, fs.readFileSync(path.join(MODULES, file), 'utf8'))),
  );

  it('are each reviewed as rendered, host-only or read whole', () => {
    expect(unreviewed([...found])).toEqual([]);
  });

  it('lists no answer that no longer exists', () => {
    expect(Object.keys(REVIEWED).filter((key) => !found.has(key))).toEqual([]);
  });

  it('gives every review a reason', () => {
    for (const [key, review] of Object.entries(REVIEWED)) expect(review.reason.trim(), key).not.toBe('');
  });

  it('fails on a new answer that pairs message with a field the review does not list', () => {
    const text = `export function lookUp() {\n  return { message: 'Found it.', extra: 1 };\n}\n`;
    expect(unreviewed(answersIn('gws-ea-example/look-up.ts', text))).toEqual([
      'gws-ea-example/look-up.ts lookUp: extra',
    ]);
    const widened = `const freeTime = async () => ({ windows: [], windows_not_listed: 0, calendar: 'x', message: '' });`;
    expect(unreviewed(answersIn('gws-ea-meetings/booking.ts', widened))).toEqual([
      'gws-ea-meetings/booking.ts freeTime: calendar, windows, windows_not_listed',
    ]);
  });
});
