# Host cards and outcomes

A request should answer three questions at a glance. What am I deciding? What changes if I agree? How do I answer? Once someone acts, the same conversation should tell them what actually happened and whether they need to do anything else.

This review covers the host’s chat writing for principals, owners, admins and people asking for access. It follows all 19 registered module approvals through their outcomes, plus gateway requests, chat access, direct notices, text replies and button labels. It includes instructions to the assistant where they affect what people hear after a payment. The principal website, provider screens, agent-authored questions, internal error codes and operator logs are outside the editorial scope.

## What changed first

1. **Prevent a second charge.** The old checkout message ended with “Check your email before retrying.” That suggested another attempt while the first order could still be in progress. The new message says what the merchant reported, who will look for the receipt and why to wait.
2. **Make permission specific.** “Allow this action once?” and “Let me use this tool without asking first?” describe very different grants. The same distinction matters for repeat reservations, recurring payments and reuse of consent.
3. **Give each message one job.** A verification follow-up no longer repeats an itemized order, spend policy and cancellation tutorial. The original message retains the decision details when the host removes its private link. If verification is the first message, it includes the disclosures.
4. **Close the loop honestly.** A click can approve a request before the service acts. The history records the decision. A separate outcome reports a failed save, lost reply or uncertain result. A declined request stays declined even if the optional reason never arrives.

## One checkout, as it reads in chat

These are synthetic text-channel examples with a single ticket, no extras and no separate seller terms. The example links are inert. Word counts use whitespace-separated tokens, including the link, currency and symbols, excluding bold markers and any attached picture. These counts compare the previous and current renderers using the same inputs. Real requests vary with the checkout and the provider’s instructions.

### Approve a payment

**Before · 94 words**

```text
Approve payment in Link

Approve this payment in Link to complete checkout.
Site: events.example
Checkout on: authorize.net (for events.example)
Item: "General Admission × 1"
Amount: $27.72 (USD)
Payment type: one-time purchase
These are the items and amount as I read them from the checkout. Link won't let the card be charged more than this amount.
Approve in Link (app.example): https://app.example/approve/demo
Tap Cancel payment below if you do not want to proceed.

From a website errand I'm working on for you.

1. Cancel payment

Quote this message with the number or name of your choice.
```

**After · 33 words**

```text
events.example · $27.72 USD

"General Admission × 1"
One-time payment through authorize.net. The checkout total is the limit.
Approve in Link (app.example)
https://app.example/approve/demo

From your browser task

React 👎 to cancel this payment.
```

### Verify with the payment app

**Before · 117 words**

```text
Link verification needed

Please finish verification in Link.
If Link is ready by Dec 12, 2026, 9:01 AM Los Angeles time, I’ll recheck the checkout and resume automatically.
Site: events.example
Checkout on: authorize.net (for events.example)
Item: "General Admission × 1"
Amount: $27.72 (USD)
Payment type: one-time purchase
These are the items and amount as I read them from the checkout. Link won't let the card be charged more than this amount.
Action required: "Confirm your bank card in Link"
Verification link (app.example): https://app.example/verify/demo
Tap Cancel payment below if you do not want to proceed.

From a website errand I'm working on for you.

1. Cancel payment

Quote this message with the number or name of your choice.
```

**After · 43 words**

```text
events.example · $27.72 USD

"Confirm your bank card in Link"
If you finish by Dec 12, 2026, 9:01 AM Los Angeles time, I’ll recheck the order and continue automatically.
Open Link (app.example)
https://app.example/verify/demo

From your browser task

React 👎 to cancel this payment.
```

In Google Chat and WhatsApp, reacting 👎 to the current payment message requests cancellation. Quoting it with “Cancel payment” still works. Channels with buttons show a single **Cancel payment** button. Approval happens in Link. A 👍 reaction cannot approve a payment.

During a card-issuance wait, the host says it is waiting for the card. A new authorization is described explicitly when the old one cannot resume. A provider’s shorter deadline wins, and another poll cannot give the same request five more minutes.

If the merchant name and amount cannot share a 60-character heading, the heading keeps the amount and currency and the full site moves into the body. A large cart shows five item descriptions and counts the remainder. The host preserves the spending limit, recurrence, disclosed fees, add-ons, agreements and applicable deadlines. Before requesting approval, it reserves room for the provider’s instructions, link and deadline. If the terms cannot fit, it stops. If an approval link makes the initial card too large, the host revokes the request. When a verification link is too long, the host keeps the instructions, deadline and cancellation action on the card and sends the complete link in a separate private message.

### Tell the truth about the order

| Evidence available                                          | What the person sees                                                                                    | What happens next                                                                                              |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Provider approved, checkout still underway                  | “Approved in Link. I’m checking out…”                                                                   | Recheck the live checkout and submit only under the existing authority.                                        |
| Merchant reports payment while collecting details           | “events.example reports that your payment went through. I’m still checking the order. Don’t pay again.” | Keep the order unresolved. Inspect any remaining ordinary fields and ask only for missing details.             |
| No matching receipt or conflicting signals                  | “I couldn’t confirm the order. I’ll check for a receipt. Don’t pay again.”                              | Hold further purchases on the site. The assistant checks for the merchant’s email before asking the principal. |
| Matching new order evidence, or a later positive resolution | “Order confirmed.”                                                                                      | Record the result. A pending edit cannot overwrite this message.                                               |

The incident that motivated the review had a payment screen still processing after the first check. The merchant later reported payment success while a separate attendee form was visible. A processor transaction ID cannot issue a ticket. The host now reads the same checkout for up to eight seconds after clearing payment credentials, extending that window to 40 seconds when the merchant says it is processing. The remaining operation budget, a closed tab or cancellation can end the wait sooner. The observer cannot click, resubmit or create a second authorization.

A merchant payment message is advisory. A matching fresh receipt or a trusted later resolution is still required. A payment-only confirmation number, a stale receipt, an unrelated frame or a mismatched total cannot establish a new order. Unknown outcomes keep the purchase block. A site-specific completion step that could charge again stays behind the normal purchase rules.

## Five decisions beyond checkout

### Granting ongoing access

**Before** · “👤 New sender”

**After** · “Give this sender access?”

A notification about a stranger has become an explicit question. After the sender and conversation, the card says “Approval gives the sender ongoing access to the agent. They may be able to read its other conversations, files, and memory or use its tools.” This is a case where adding words improves the decision.

### Changing an app permission

**Before** · “Stop asking before Calendar runs create_event?”

**After** · “Let me use this tool without asking first?”

The body names the app, host and exact tool, then says “This applies to future requests. You can change it in Connections.” A one-time request names the action when the host recognizes it. Other requests ask “Allow this action once?”

### Approving a catalog action

For a Chowdeck order, lead with the decision and total. Show the restaurant, quantities, charges, destination and payment method once. Leave checkout IDs, fingerprints and the full quote on the private details page. If the page is unavailable, show the exact arguments below the verified breakdown when both fit. This example uses synthetic values.

```text
Place this Chowdeck order for NGN 8,500?
"Corner Kitchen"
2 × "Jollof rice"
Items 7,000 · Delivery 1,000 · Service 250 · Tip 500 · Promo −250
Deliver to "1 Example Road, Lagos"
Pay with Visa debit ••1234
Full details
https://assistant.example/connections/held/example
Chowdeck quote expires Jan 1, 2030, 1:05 PM Lagos time
```

The host matches the [Chowdeck quote](https://chowdeck-api.readme.io/docs/mcp-tools) by checkout ID and fingerprint. Approval expires at the earlier of the quote deadline and the normal 24-hour limit. The host checks that deadline again before sending the order. For NGN, 850,005 kobo appears as NGN 8,500.05. If the item list is too long, keep the total and link to the full order. If the format changes, point to the details without guessing a price. When the private page is unavailable, ask the shopper to check the total in Chowdeck and keep raw amounts out of chat.

| App      | What the short card covers                                                                                                                            |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chowdeck | Confirm an order or save an address.                                                                                                                  |
| Link     | Rename a card or change the default. Show the matching brand and last four digits. Link still handles its own payment approvals.                      |
| Shop     | Show the live [checkout summary](https://shop.dev/docs/checkout). Recheck the order immediately before submitting it. Ask again if the order changed. |
| Todoist  | Add tasks or projects, or complete tasks with names from the [task search](https://github.com/Doist/todoist-mcp/blob/main/src/tools/find-tasks.ts).   |
| Notion   | Create standalone pages with a title and optional text.                                                                                               |
| Granola  | Create a folder with a title and optional description.                                                                                                |

Other calls, unfamiliar formats and oversized previews use the standard card. The principal can answer in chat or in Connections. The formatter never changes the arguments sent to an app.

The Shop card shows the selected payment method and every checkout warning. If the warnings won’t fit, the principal can decline in chat or open the full review in Connections to approve. The approval record holds a masked label and a digest of the original request. The host retrieves the payment method again from Shop and checks the exact request against that digest before submitting. If two methods look the same, the principal chooses in Shop.

Shop uses separate requests to read and place an order. The host reads the checkout for the card, then compares a fresh read with the approved order in the same app queue as the purchase. Changes to items, amounts, currency, delivery, payment or disclosures require a new decision. This includes new wording such as “Final sale” in the summary. Changes to spacing or bold formatting alone keep the approval valid. When Shop repeats a stale summary, the host removes it from chat and the full review. Without a usable summary, the shopper needs independent item, currency and total details to approve. Otherwise, the host directs them to Shop.

The host respects the permission on `get_checkout`. If the read needs separate approval, the checkout is no longer ready, or the selected payment method is gone, the host leaves the order unsubmitted. Shop can still change a price between the last read and the purchase. Only the merchant can lock those terms.

#### Checking for changes

Run `pnpm exec vitest run src/modules/gws-ea-connections/{catalog-card,held-calls}.test.ts`. The tests use synthetic examples, including changed responses. They never place an order. The relay also checks the fields the cards use as real results arrive. Look for `Catalog approval card output changed` in the host log. It names the app and tool without recording their data. `Using standard catalog approval card` can also mean the relevant earlier result was missing or expired.

When an output changes, reproduce the new shape with invented values, confirm the standard card still works, then update the reader and expected copy together. Never commit raw tool responses.

### Trusting an email address

**Before** · “Add one of your email addresses?”

**After** · “Trust this email address?”

The old heading made a security decision sound like editing contact information. The revised card shows the full address on its own line and states the consequences. Someone with access to that account could send instructions and open private pages.

### Losing a reply

**Before** · “Something went wrong on my side and I couldn't finish that. Please send it again.”

**After** · “I couldn’t send my reply. Ask me for an update before repeating your request.”

The host knows the reply failed. It may have already done the work. Someone who asked the assistant to send an invitation or place an order needs a status check first.

### Declining with a reason

**Before** · “Reject with reason…” followed by a permanent “Rejected (awaiting reason)” label.

**After** · “Decline with a reason” followed by “Declined” in history. The next message says “I’ll share your next reply with the agent. Send a one-line reason within 5 minutes, or I’ll decline without a reason.”

The card can stay accurate after five minutes even if the person leaves the conversation. The prompt makes clear who will read the next reply.

## Decision inventory

Each row maps to a registered action in [the approval inventory](../src/modules/gws-ea-rejection-notes.test.ts). These are review criteria for the full request and its outcome. Some actions report their result to the assistant, which can then explain it in the conversation. A silent internal settlement does not generate another chat message.

| Action                          | What the request and outcome must make clear                                                                                                                                                                                            |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `browser_payment_status`        | Show merchant, currency, limit, relevant processor, terms and the current private action. Keep approval, verification, payment and order confirmation distinct.                                                                         |
| `browser_purchase`              | Show the account and items, amount due now, any different total, future obligations and changes. Call out a possible duplicate and the risk of paying twice. Close a changed request without suggesting its old approval still applies. |
| `browser_consent`               | Identify the site and any separate form origin. Quote the exact words. Explain reuse until withdrawn and that changed wording requires a new decision.                                                                                  |
| `browser_takeover`              | Name the site, deadline and **Hand back** control. A handback means the assistant will check the page. Only the site can establish success. Remove the live handoff link on close.                                                      |
| `browser_credential_release`    | State which signup or password change is uncertain. Explain what will be discarded, which saved login remains and how email recovery can help. Releasing a hold cannot undo a change on the site.                                       |
| `browser_watch_setup`           | Name the reservation window, venue, party, price and fee limits, cancellation cutoff and end time. At most one booking can result across the watched places for this task.                                                              |
| `browser_reservation_guarantee` | Name future cancellation and no-show exposure, what the new limit replaces and how to withdraw permission. Separate deposits, holds, trials and subscriptions still need review.                                                        |
| `principal_address_add`         | Show the whole address. Explain who can give instructions by email and access the shared folder and private pages, including saved logins.                                                                                              |
| `private_value_remove`          | Identify the protected detail by kind and label. Explain what the assistant could share after removal.                                                                                                                                  |
| `artifact_share_private_values` | Show the exact saved revision, audience, sensitive categories, access end and any earlier response deadline. Resolve each time against the principal’s location at that moment.                                                         |
| `add_app`                       | Name the app, host, sign-in method and what connecting enables. Distinguish adding an app from signing in to it.                                                                                                                        |
| `delete_app`                    | State that removing an app disconnects it and takes it off the Connections list.                                                                                                                                                        |
| `app_tool_ask`                  | State whether future uses require permission. Point to Connections for changing that choice.                                                                                                                                            |
| `app_tool_call`                 | Ask about one action. Show the decision and its consequences. Keep the exact arguments available in the card or its private details.                                                                                                    |
| `install_packages`              | Keep exact package names and the agent’s reason separate. Explain the rebuild and restart.                                                                                                                                              |
| `add_mcp_server`                | Identify the server, command and arguments. Show the untrusted reason separately from the configuration.                                                                                                                                |
| `create_agent`                  | Identify the proposed agent and configuration. Keep the supplied name and purpose distinct from the host’s request.                                                                                                                     |
| `a2a_message_gate`              | Name both agents and display the message and attachments. Approval authorizes that send.                                                                                                                                                |
| `cli_command`                   | Preserve the full command and flags in a separate block so the approver can inspect exactly what will run.                                                                                                                              |

## Other messages in the same conversation

| Surface                       | Editorial decision                                                                                                                                                                                                                 |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gateway                       | Preserve the operation and resource without private query values. Explain the single-request scope. If the service result is uncertain, say “You approved this request. I couldn’t confirm the result. Check before trying again.” |
| Admin commands                | A denied command names the missing permission and the command itself. The host does not run it or repeat its arguments.                                                                                                            |
| Sender and channel access     | Name who requested access and where. Explain ongoing access to conversations, files, memory and tools. Keep that warning when choosing an existing agent. Distinguish requesting an agent, creating it and connecting it.          |
| Declining access              | Give the sender a neutral explanation. Tell the owner what was left untouched and how to grant access. Keep owner instructions out of the sender’s message.                                                                        |
| Profile changes               | Name the changed fields and show old and new values. Offer to undo unexpected changes.                                                                                                                                             |
| Inbox                         | Separate an unavailable inbox, an unreadable email, a batch set aside and an unverified sender. Include the next useful step for the specific verification failure. Quote the sender and subject when available.                   |
| Service and delivery failures | Distinguish a lost reply from an interrupted turn. Ask for a status check before repeating work. An outage tells the person there is nothing for them to fix.                                                                      |
| Shared question delivery      | Preserve the question and supplied answer options. Give one answer hint for the current channel. Name a missing attachment and retire stale controls.                                                                              |
| Reason collection             | Use **Approve**, **Decline** and **Decline with a reason**. Explain who gets the next reply, the five-minute window and what happens without a reply.                                                                              |
| Text and button history       | A binding decision keeps its facts. An expired or replaced step drops its private action. A private verification link belongs only in the principal message, including when the original message cannot be edited.                 |

## How to review future copy

- Start with the verb and the object, or the outcome when one is already known. Read the title and button together. Remove any instruction that merely names a button again.
- Say “I” for the assistant’s work and “you” for the reader’s choices. Attribute uncertain claims to the merchant or service that made them. Use plain, calm language around money, identity and failure.
- Keep the scope visible. Once, each time, until a deadline and until revoked are materially different. Full addresses, exact commands and fees are worth the space.
- Quote text supplied by sites, apps and other people. On text channels, read the finished message with its origin, attachment warning and reply hint. Test long names, missing details, an edited card and a quoted reply.
- Test what reaches the assistant as well as what reaches the person. Private action text must stay out of request notes, tool results, quoted snapshots and reaction excerpts. The excerpt filter relies on host wording, so update the matching cases and both channel tests when changing those lines.
- A channel can refuse a message edit. Removing a link from an edited message cannot erase a screenshot, cached notification or an earlier copy. Authorization expiry and cancellation remain server-side checks.

The editorial approach draws on [Mailchimp’s content style guide](https://github.com/mailchimp/content-style-guide) and its [voice and tone guidance](https://styleguide.mailchimp.com/voice-and-tone/), [Material’s writing principles](https://m2.material.io/design/communication/writing.html#principles) and [GOV.UK guidance on buttons](https://design-system.service.gov.uk/components/button/). The shared emphasis is on a clear decision, an appropriate tone for the situation and an action label that makes sense on its own.
