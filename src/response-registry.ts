/**
 * Response handler registry.
 *
 * Extracted from index.ts so that modules calling `registerResponseHandler()`
 * at import time don't hit a TDZ error on the const-array declaration.
 * index.ts imports src/modules/index.js for its side effects, which triggers
 * module registrations that would otherwise happen before index.ts's own
 * const initializers have run.
 *
 * Keep this file's imports minimal: only log.js, nothing from modules/* or
 * index.ts itself. Any file imported here must not in turn import from
 * src/index.ts, or the cycle returns.
 */
import { log } from './log.js';

export interface ResponsePayload {
  questionId: string;
  instance?: string;
  messageId?: string;
  value: string;
  /** The reason given with a rejection (ActionAnswer.reason). */
  reason?: string;
  userId: string | null;
  channelType: string;
  platformId: string;
  threadId: string | null;
  /** Set by dispatchResponse: a handler with slow work after its decision calls it once the decision is recorded. */
  accepted?: () => void;
}

/**
 * What a click did. A card shows a resolution only for 'accepted'. 'refused':
 * the clicker may not answer it, so it keeps its buttons. 'closed': the request
 * is gone (its session, event or target vanished), so the card says it is no
 * longer available. 'ignored': nothing was decided (already resolved, expired,
 * not ours).
 */
export type ResponseOutcome = 'accepted' | 'refused' | 'closed' | 'ignored';

/**
 * Returns the click's outcome when the handler owns it, else false to pass it
 * on. true (handlers written before outcomes) owns the click but shows
 * nothing: such handlers returned true for refused clicks too.
 */
export type ResponseHandler = (payload: ResponsePayload) => Promise<ResponseOutcome | boolean>;

const responseHandlers: ResponseHandler[] = [];

export function registerResponseHandler(handler: ResponseHandler, options: { prepend?: boolean } = {}): void {
  if (options.prepend) responseHandlers.unshift(handler);
  else responseHandlers.push(handler);
}

export function getResponseHandlers(): readonly ResponseHandler[] {
  return responseHandlers;
}

/**
 * Offers a click to each handler in turn until one owns it. Resolves with its
 * outcome as soon as that is known (an early `accepted()` call or the
 * handler's return); an unowned or failed click is 'ignored' unless
 * `options.rethrow` is set and the handler throws before accepting (so an
 * at-least-once channel can redeliver the answer).
 */
export function dispatchResponse(payload: ResponsePayload, options?: { rethrow?: boolean }): Promise<ResponseOutcome> {
  return new Promise((resolve, reject) => {
    void (async () => {
      let accepted = false;
      const owned = {
        ...payload,
        accepted: () => {
          accepted = true;
          resolve('accepted');
        },
      };
      for (const handler of responseHandlers) {
        try {
          const outcome = await handler(owned);
          // So a skill author can see why the card didn't change.
          if (outcome === true) log.warn('Response handler returned true: nothing shown', { code: 'legacy_true' });
          if (outcome) return resolve(outcome === true ? 'ignored' : outcome);
          // A handler that accepted the click owns it, whatever it returns.
          if (accepted) return;
        } catch (err) {
          // An answer the channel hands over again is not lost yet.
          const comesAgain = options?.rethrow === true && !accepted;
          if (comesAgain) log.warn('Response handler threw', { questionId: payload.questionId, err });
          else log.error('Response handler threw', { questionId: payload.questionId, err });
          // A handler that accepted the click owns it, even when its follow-up work throws.
          if (accepted) return;
          if (comesAgain) return reject(err);
        }
      }
      log.warn('Unclaimed response', { questionId: payload.questionId, value: payload.value });
      resolve('ignored');
    })();
  });
}
