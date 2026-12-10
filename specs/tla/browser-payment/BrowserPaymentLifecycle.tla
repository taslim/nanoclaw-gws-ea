---- MODULE BrowserPaymentLifecycle ----
EXTENDS Naturals

CONSTANTS
    FixAtomicClaim,          \* TRUE: atomic CAS transitions in SQLite; FALSE: non-atomic read-then-write
    FixRevokingOutbox,       \* TRUE: durable 'revoking' state retried by sweeper until provider confirms cancel
    FixCreatingOrphanLookup, \* TRUE: crash in 'creating'/'issuing'(pre-extId) checks provider for orphan and revokes it
    FixPressOnApprovedCheckout \* TRUE: the press re-checks the merchant and its origin after the fill, just before it presses

VARIABLES
    intentState,             \* 10 persisted states + "none" (pre-insert)
    approvalMode,            \* "none" | "external" | "host_card"
    authState,               \* SpendingAuthority state in DB
    attemptRes,              \* PurchaseAttempt resolution: "none" | "open" | "committed" | "not_committed"
    intentCancel,            \* Intent-level cancel: "live" | "cancel_requested" | "cancelled"
    jobCancel,               \* Job-level cancel: "live" | "cancel_requested" | "cancelled"
    extState,                \* External provider spend request state
    extIdKnown,              \* Whether DB persisted external_request_id
    extEverApproved,         \* Ghost: principal approved (in external provider or via GWS-EA host_card)
    instrumentMode,          \* "none" | "card" | "lpt"
    checkoutLeft,            \* Whether the tab left the approved merchant, or the press its approved origin
    checkoutLeftAtPress,     \* Ghost: whether the checkout had left when the commit press ran
    secretsInDom,            \* Whether PAN/CVC/LPT currently sits in Chrome DOM fields
    cardTouchedChrome,       \* Ghost: PAN/CVC ever entered Chrome
    lptExchanged,            \* Whether LPT token exchange completed in Stripe iframe
    siteBlocked,             \* Whether gws_ea_browser_purchase_blocks blocks the merchant site
    pressCount,              \* Number of times commit button was pressed
    fillCount,               \* Number of times host filled card/token into Chrome
    pollerSeen,              \* Stale snapshot held by a concurrent Poller between read and write
    workerPc,                \* Worker program counter for modeling non-atomic steps and crashes
    hostCrashed,             \* Whether the host process is currently down (awaiting StartupRecovery)
    crashCount               \* Bounded crash counter so TLC state space is finite (<= 1)

vars == <<
    intentState, approvalMode, authState, attemptRes, intentCancel, jobCancel,
    extState, extIdKnown, extEverApproved, instrumentMode, checkoutLeft,
    checkoutLeftAtPress, secretsInDom, cardTouchedChrome, lptExchanged,
    siteBlocked, pressCount, fillCount, pollerSeen, workerPc, hostCrashed, crashCount
>>

IntentStates == {
    "none", "creating", "awaiting_approval", "requires_action",
    "approved_ready", "issuing", "committing", "committed",
    "unconfirmed", "revoking", "aborted"
}

ApprovalModes == {"none", "external", "host_card"}
AuthStates == {"none", "live", "committing", "committed", "unknown", "revoked"}
AttemptStates == {"none", "open", "committed", "not_committed", "reconciled_not_placed"}
CancelStates == {"live", "cancel_requested", "cancelled"}
ExtStates == {"none", "pending", "requires_action", "approved", "declined", "expired", "cancelled"}
WorkerPcs == {
    "idle",
    "creating_call",          \* In-flight provider.createAuthorization (external mode)
    "commit_reverify_1",      \* Re-verifying live checkout before issuing credential
    "issuing_call",           \* In-flight createAuthorization (host_card) + issueCredential (+ LPT exchange)
    "commit_reverify_2",      \* Re-verifying live checkout after issue, before begin()
    "filling_and_pressing",   \* After begin() committed: filling Chrome & pressing commit
    "awaiting_confirm"        \* After press: reading confirmation / settling
}

CancelActive == intentCancel /= "live" \/ jobCancel /= "live"

Init ==
    /\ intentState = "none"
    /\ approvalMode = "none"
    /\ authState = "none"
    /\ attemptRes = "none"
    /\ intentCancel = "live"
    /\ jobCancel = "live"
    /\ extState = "none"
    /\ extIdKnown = FALSE
    /\ extEverApproved = FALSE
    /\ instrumentMode = "none"
    /\ checkoutLeft = FALSE
    /\ checkoutLeftAtPress = FALSE
    /\ secretsInDom = FALSE
    /\ cardTouchedChrome = FALSE
    /\ lptExchanged = FALSE
    /\ siteBlocked = FALSE
    /\ pressCount = 0
    /\ fillCount = 0
    /\ pollerSeen = "none"
    /\ workerPc = "idle"
    /\ hostCrashed = FALSE
    /\ crashCount = 0

\* ------------------------------------------------------------------
\* 1A. Worker starts external-approval payment intent (e.g., Link)
\* ------------------------------------------------------------------
StartCreateExternal(mode) ==
    /\ ~hostCrashed
    /\ intentState = "none"
    /\ jobCancel = "live"
    /\ workerPc = "idle"
    /\ mode \in {"card", "lpt"}
    /\ approvalMode' = "external"
    /\ intentState' = "creating"
    /\ instrumentMode' = mode
    /\ workerPc' = "creating_call"
    /\ UNCHANGED <<authState, attemptRes, intentCancel, jobCancel, extState, extIdKnown,
                   extEverApproved, checkoutLeft, checkoutLeftAtPress, secretsInDom,
                   cardTouchedChrome, lptExchanged, siteBlocked, pressCount, fillCount,
                   pollerSeen, hostCrashed, crashCount>>

\* 1B. Worker starts host_card payment intent (waits on GWS-EA PURCHASE_APPROVAL card; no external RPC yet)
StartHostCard ==
    /\ ~hostCrashed
    /\ intentState = "none"
    /\ jobCancel = "live"
    /\ workerPc = "idle"
    /\ approvalMode' = "host_card"
    /\ intentState' = "awaiting_approval"
    /\ instrumentMode' = "card"
    /\ UNCHANGED <<authState, attemptRes, intentCancel, jobCancel, extState, extIdKnown,
                   extEverApproved, checkoutLeft, checkoutLeftAtPress, secretsInDom,
                   cardTouchedChrome, lptExchanged, siteBlocked, pressCount, fillCount,
                   pollerSeen, workerPc, hostCrashed, crashCount>>

\* Principal approves GWS-EA PURCHASE_APPROVAL card for host_card mode
PrincipalApprovesHostCard ==
    /\ ~hostCrashed
    /\ approvalMode = "host_card"
    /\ intentState = "awaiting_approval"
    /\ ~CancelActive
    /\ intentState' = "approved_ready"
    /\ authState' = "live"
    /\ extEverApproved' = TRUE
    /\ UNCHANGED <<approvalMode, attemptRes, intentCancel, jobCancel, extState, extIdKnown,
                   instrumentMode, checkoutLeft, checkoutLeftAtPress, secretsInDom,
                   cardTouchedChrome, lptExchanged, siteBlocked, pressCount, fillCount,
                   pollerSeen, workerPc, hostCrashed, crashCount>>

\* External provider accepts createAuthorization (may happen before DB writes external_request_id!)
ProviderCreateAccepts ==
    /\ ~hostCrashed
    /\ workerPc = "creating_call"
    /\ approvalMode = "external"
    /\ extState = "none"
    /\ extState' \in {"pending", "requires_action"}
    /\ UNCHANGED <<intentState, approvalMode, authState, attemptRes, intentCancel, jobCancel,
                   extIdKnown, extEverApproved, instrumentMode, checkoutLeft,
                   checkoutLeftAtPress, secretsInDom, cardTouchedChrome, lptExchanged,
                   siteBlocked, pressCount, fillCount, pollerSeen, workerPc, hostCrashed, crashCount>>

\* Worker persists external_request_id and transitions based on exact returned status.
FinishCreateSuccess ==
    /\ ~hostCrashed
    /\ workerPc = "creating_call"
    /\ approvalMode = "external"
    /\ extState /= "none"
    /\ extIdKnown' = TRUE
    /\ workerPc' = "idle"
    /\ IF ~CancelActive /\ intentState = "creating"
          THEN CASE extState = "pending" ->
                      /\ intentState' = "awaiting_approval"
                      /\ UNCHANGED <<authState, intentCancel, jobCancel>>
                 [] extState = "requires_action" ->
                      /\ intentState' = "requires_action"
                      /\ UNCHANGED <<authState, intentCancel, jobCancel>>
                 [] extState = "approved" ->
                      /\ intentState' = "approved_ready"
                      /\ authState' = "live"
                      /\ UNCHANGED <<intentCancel, jobCancel>>
                 [] extState \in {"declined", "expired", "cancelled"} ->
                      /\ intentState' = "aborted"
                      /\ UNCHANGED <<authState, intentCancel, jobCancel>>
          ELSE /\ intentState' = IF FixRevokingOutbox /\ extState \notin {"declined", "expired", "cancelled"}
                                    THEN "revoking"
                                    ELSE "aborted"
               /\ IF intentCancel = "cancel_requested" THEN intentCancel' = "cancelled" ELSE UNCHANGED intentCancel
               /\ IF jobCancel = "cancel_requested" THEN jobCancel' = "cancelled" ELSE UNCHANGED jobCancel
               /\ UNCHANGED authState
    /\ UNCHANGED <<approvalMode, attemptRes, extState, extEverApproved, instrumentMode,
                   checkoutLeft, checkoutLeftAtPress, secretsInDom, cardTouchedChrome,
                   lptExchanged, siteBlocked, pressCount, fillCount, pollerSeen, hostCrashed, crashCount>>

FinishCreateFailed ==
    /\ ~hostCrashed
    /\ workerPc = "creating_call"
    /\ approvalMode = "external"
    /\ extState = "none"
    /\ intentState' = "aborted"
    /\ workerPc' = "idle"
    /\ IF intentCancel = "cancel_requested" THEN intentCancel' = "cancelled" ELSE UNCHANGED intentCancel
    /\ IF jobCancel = "cancel_requested" THEN jobCancel' = "cancelled" ELSE UNCHANGED jobCancel
    /\ UNCHANGED <<approvalMode, authState, attemptRes, extState, extIdKnown, extEverApproved,
                   instrumentMode, checkoutLeft, checkoutLeftAtPress, secretsInDom,
                   cardTouchedChrome, lptExchanged, siteBlocked, pressCount, fillCount,
                   pollerSeen, hostCrashed, crashCount>>

\* ------------------------------------------------------------------
\* 2. External Principal & Environment Events (asynchronous!)
\* ------------------------------------------------------------------
PrincipalApprovesInProvider ==
    /\ extState \in {"pending", "requires_action"}
    /\ extState' = "approved"
    /\ extEverApproved' = TRUE
    /\ UNCHANGED <<intentState, approvalMode, authState, attemptRes, intentCancel, jobCancel,
                   extIdKnown, instrumentMode, checkoutLeft, checkoutLeftAtPress,
                   secretsInDom, cardTouchedChrome, lptExchanged, siteBlocked, pressCount,
                   fillCount, pollerSeen, workerPc, hostCrashed, crashCount>>

PrincipalDeclinesInProvider ==
    /\ extState \in {"pending", "requires_action"}
    /\ extState' = "declined"
    /\ UNCHANGED <<intentState, approvalMode, authState, attemptRes, intentCancel, jobCancel,
                   extIdKnown, extEverApproved, instrumentMode, checkoutLeft,
                   checkoutLeftAtPress, secretsInDom, cardTouchedChrome, lptExchanged,
                   siteBlocked, pressCount, fillCount, pollerSeen, workerPc, hostCrashed, crashCount>>

ProviderRequestExpires ==
    /\ extState \in {"pending", "requires_action", "approved"}
    /\ extState' = "expired"
    /\ UNCHANGED <<intentState, approvalMode, authState, attemptRes, intentCancel, jobCancel,
                   extIdKnown, extEverApproved, instrumentMode, checkoutLeft,
                   checkoutLeftAtPress, secretsInDom, cardTouchedChrome, lptExchanged,
                   siteBlocked, pressCount, fillCount, pollerSeen, workerPc, hostCrashed, crashCount>>

HostCardExpires ==
    /\ ~hostCrashed
    /\ approvalMode = "host_card"
    /\ intentState = "awaiting_approval"
    /\ intentState' = "aborted"
    /\ UNCHANGED <<approvalMode, authState, attemptRes, intentCancel, jobCancel, extState,
                   extIdKnown, extEverApproved, instrumentMode, checkoutLeft,
                   checkoutLeftAtPress, secretsInDom, cardTouchedChrome, lptExchanged,
                   siteBlocked, pressCount, fillCount, pollerSeen, workerPc, hostCrashed, crashCount>>

ProviderStepUpRequired ==
    /\ extState = "pending"
    /\ extState' = "requires_action"
    /\ UNCHANGED <<intentState, approvalMode, authState, attemptRes, intentCancel, jobCancel,
                   extIdKnown, extEverApproved, instrumentMode, checkoutLeft,
                   checkoutLeftAtPress, secretsInDom, cardTouchedChrome, lptExchanged,
                   siteBlocked, pressCount, fillCount, pollerSeen, workerPc, hostCrashed, crashCount>>

\* The host reads no total from the page: a higher charge is the connector's to decline. What the host binds is the
\* merchant site and the press's origin, and the page can leave either at any point before the press.
CheckoutLeavesApprovedMerchant ==
    /\ ~checkoutLeft
    /\ \/ intentState \in {"awaiting_approval", "requires_action", "approved_ready", "issuing"}
       \/ intentState = "committing" /\ workerPc = "filling_and_pressing"
    /\ checkoutLeft' = TRUE
    /\ UNCHANGED <<intentState, approvalMode, authState, attemptRes, intentCancel, jobCancel,
                   extState, extIdKnown, extEverApproved, instrumentMode, checkoutLeftAtPress,
                   secretsInDom, cardTouchedChrome, lptExchanged, siteBlocked, pressCount,
                   fillCount, pollerSeen, workerPc, hostCrashed, crashCount>>

\* ------------------------------------------------------------------
\* 3. Poller (ONLY polls approvalMode = "external" AND extIdKnown!)
\* ------------------------------------------------------------------
PollerRead ==
    /\ ~hostCrashed
    /\ approvalMode = "external"
    /\ intentState \in {"awaiting_approval", "requires_action"}
    /\ extIdKnown
    /\ pollerSeen = "none"
    /\ pollerSeen' = extState
    /\ UNCHANGED <<intentState, approvalMode, authState, attemptRes, intentCancel, jobCancel,
                   extState, extIdKnown, extEverApproved, instrumentMode, checkoutLeft,
                   checkoutLeftAtPress, secretsInDom, cardTouchedChrome, lptExchanged,
                   siteBlocked, pressCount, fillCount, workerPc, hostCrashed, crashCount>>

PollerApply ==
    /\ ~hostCrashed
    /\ pollerSeen /= "none"
    /\ IF FixAtomicClaim
          THEN IF intentState \in {"awaiting_approval", "requires_action"} /\ ~CancelActive
                  THEN CASE pollerSeen = "approved" ->
                               /\ intentState' = "approved_ready"
                               /\ authState' = "live"
                               /\ pollerSeen' = "none"
                          [] pollerSeen = "requires_action" ->
                               /\ intentState' = "requires_action"
                               /\ pollerSeen' = "none"
                               /\ UNCHANGED authState
                          [] pollerSeen \in {"declined", "expired", "cancelled"} ->
                               /\ intentState' = "aborted"
                               /\ pollerSeen' = "none"
                               /\ UNCHANGED authState
                          [] OTHER ->
                               /\ pollerSeen' = "none"
                               /\ UNCHANGED <<intentState, authState>>
                  ELSE /\ pollerSeen' = "none"
                       /\ UNCHANGED <<intentState, authState>>
          ELSE CASE pollerSeen = "approved" ->
                      /\ intentState' = "approved_ready"
                      /\ authState' = "live"
                      /\ pollerSeen' = "none"
                 [] pollerSeen \in {"declined", "expired", "cancelled"} ->
                      /\ intentState' = "aborted"
                      /\ pollerSeen' = "none"
                      /\ UNCHANGED authState
                 [] OTHER ->
                      /\ pollerSeen' = "none"
                      /\ UNCHANGED <<intentState, authState>>
    /\ UNCHANGED <<approvalMode, attemptRes, intentCancel, jobCancel, extState, extIdKnown,
                   extEverApproved, instrumentMode, checkoutLeft, checkoutLeftAtPress,
                   secretsInDom, cardTouchedChrome, lptExchanged, siteBlocked, pressCount,
                   fillCount, workerPc, hostCrashed, crashCount>>

\* ------------------------------------------------------------------
\* 4. Worker executes approved purchase
\* ------------------------------------------------------------------
WorkerClaimCommit ==
    /\ ~hostCrashed
    /\ workerPc = "idle"
    /\ intentState = "approved_ready"
    /\ authState = "live"
    /\ IF FixAtomicClaim THEN ~CancelActive ELSE TRUE
    /\ workerPc' = "commit_reverify_1"
    /\ UNCHANGED <<intentState, approvalMode, authState, attemptRes, intentCancel, jobCancel,
                   extState, extIdKnown, extEverApproved, instrumentMode, checkoutLeft,
                   checkoutLeftAtPress, secretsInDom, cardTouchedChrome, lptExchanged,
                   siteBlocked, pressCount, fillCount, pollerSeen, hostCrashed, crashCount>>

WorkerReverify1 ==
    /\ ~hostCrashed
    /\ workerPc = "commit_reverify_1"
    /\ IF checkoutLeft \/ (FixAtomicClaim /\ CancelActive)
          THEN /\ intentState' = IF FixRevokingOutbox /\ extState \notin {"none", "cancelled", "declined", "expired"}
                                    THEN "revoking"
                                    ELSE "aborted"
               /\ authState' = "revoked"
               /\ workerPc' = "idle"
          ELSE /\ intentState' = "issuing"
               /\ workerPc' = "issuing_call"
               /\ UNCHANGED authState
    /\ UNCHANGED <<approvalMode, attemptRes, intentCancel, jobCancel, extState, extIdKnown,
                   extEverApproved, instrumentMode, checkoutLeft, checkoutLeftAtPress,
                   secretsInDom, cardTouchedChrome, lptExchanged, siteBlocked, pressCount,
                   fillCount, pollerSeen, hostCrashed, crashCount>>

\* For host_card mode: createAuthorization happens inside issuing_call before issueCredential!
HostCardProviderCreatesInIssuing ==
    /\ ~hostCrashed
    /\ workerPc = "issuing_call"
    /\ approvalMode = "host_card"
    /\ intentState = "issuing"
    /\ extState = "none"
    /\ extState' = "approved"
    /\ UNCHANGED <<intentState, approvalMode, authState, attemptRes, intentCancel, jobCancel,
                   extIdKnown, extEverApproved, instrumentMode, checkoutLeft,
                   checkoutLeftAtPress, secretsInDom, cardTouchedChrome, lptExchanged,
                   siteBlocked, pressCount, fillCount, pollerSeen, workerPc, hostCrashed, crashCount>>

WorkerIssueSucceeds ==
    /\ ~hostCrashed
    /\ workerPc = "issuing_call"
    /\ intentState = "issuing"
    /\ extState = "approved"
    /\ extIdKnown' = TRUE
    /\ workerPc' = "commit_reverify_2"
    /\ IF instrumentMode = "lpt"
          THEN /\ fillCount' = fillCount + 1
               /\ lptExchanged' = TRUE
               /\ secretsInDom' = TRUE
          ELSE UNCHANGED <<fillCount, lptExchanged, secretsInDom>>
    /\ UNCHANGED <<intentState, approvalMode, authState, attemptRes, intentCancel, jobCancel,
                   extState, extEverApproved, instrumentMode, checkoutLeft,
                   checkoutLeftAtPress, cardTouchedChrome, siteBlocked, pressCount,
                   pollerSeen, hostCrashed, crashCount>>

WorkerIssueOrLptFails ==
    /\ ~hostCrashed
    /\ workerPc = "issuing_call"
    /\ intentState = "issuing"
    /\ intentState' = IF FixRevokingOutbox /\ extState \notin {"none", "cancelled", "declined", "expired"}
                         THEN "revoking"
                         ELSE "aborted"
    /\ authState' = "revoked"
    /\ secretsInDom' = FALSE
    /\ workerPc' = "idle"
    /\ IF intentCancel = "cancel_requested" THEN intentCancel' = "cancelled" ELSE UNCHANGED intentCancel
    /\ IF jobCancel = "cancel_requested" THEN jobCancel' = "cancelled" ELSE UNCHANGED jobCancel
    /\ UNCHANGED <<approvalMode, attemptRes, extState, extIdKnown, extEverApproved,
                   instrumentMode, checkoutLeft, checkoutLeftAtPress, cardTouchedChrome,
                   lptExchanged, siteBlocked, pressCount, fillCount, pollerSeen, hostCrashed, crashCount>>

WorkerBeginCommit ==
    /\ ~hostCrashed
    /\ workerPc = "commit_reverify_2"
    /\ intentState = "issuing"
    /\ IF FixAtomicClaim /\ CancelActive
          THEN /\ intentState' = IF FixRevokingOutbox /\ extState \notin {"none", "cancelled", "declined", "expired"}
                                    THEN "revoking"
                                    ELSE "aborted"
               /\ authState' = "revoked"
               /\ secretsInDom' = FALSE
               /\ workerPc' = "idle"
               /\ IF intentCancel = "cancel_requested" THEN intentCancel' = "cancelled" ELSE UNCHANGED intentCancel
               /\ IF jobCancel = "cancel_requested" THEN jobCancel' = "cancelled" ELSE UNCHANGED jobCancel
               /\ UNCHANGED attemptRes
          ELSE /\ intentState' = "committing"
               /\ authState' = "committing"
               /\ attemptRes' = "open"
               /\ workerPc' = "filling_and_pressing"
               /\ UNCHANGED <<intentCancel, jobCancel, secretsInDom>>
    /\ UNCHANGED <<approvalMode, extState, extIdKnown, extEverApproved, instrumentMode,
                   checkoutLeft, checkoutLeftAtPress, cardTouchedChrome, lptExchanged,
                   siteBlocked, pressCount, fillCount, pollerSeen, hostCrashed, crashCount>>

WorkerFillAndPressSucceeds ==
    /\ ~hostCrashed
    /\ workerPc = "filling_and_pressing"
    /\ intentState = "committing"
    /\ IF FixPressOnApprovedCheckout THEN ~checkoutLeft ELSE TRUE
    /\ pressCount' = pressCount + 1
    /\ checkoutLeftAtPress' = checkoutLeft
    /\ IF instrumentMode = "card"
          THEN /\ fillCount' = fillCount + 1
               /\ cardTouchedChrome' = TRUE
               /\ secretsInDom' = TRUE
          ELSE UNCHANGED <<fillCount, cardTouchedChrome, secretsInDom>>
    /\ workerPc' = "awaiting_confirm"
    /\ UNCHANGED <<intentState, approvalMode, authState, attemptRes, intentCancel, jobCancel,
                   extState, extIdKnown, extEverApproved, instrumentMode, checkoutLeft,
                   lptExchanged, siteBlocked, pollerSeen, hostCrashed, crashCount>>

\* A fill that fails, a press that never enables or stops for consent, or one refused because the checkout left,
\* in either instrument mode: nothing was pressed.
WorkerFillFailsBeforePress ==
    /\ ~hostCrashed
    /\ workerPc = "filling_and_pressing"
    /\ intentState = "committing"
    /\ attemptRes' = "not_committed"
    /\ authState' = "revoked"
    /\ secretsInDom' = FALSE
    /\ intentState' = IF FixRevokingOutbox /\ extState \notin {"none", "cancelled", "declined", "expired"}
                         THEN "revoking"
                         ELSE "aborted"
    /\ workerPc' = "idle"
    /\ IF intentCancel = "cancel_requested" THEN intentCancel' = "cancelled" ELSE UNCHANGED intentCancel
    /\ IF jobCancel = "cancel_requested" THEN jobCancel' = "cancelled" ELSE UNCHANGED jobCancel
    /\ UNCHANGED <<approvalMode, extState, extIdKnown, extEverApproved, instrumentMode,
                   checkoutLeft, checkoutLeftAtPress, cardTouchedChrome, lptExchanged,
                   siteBlocked, pressCount, fillCount, pollerSeen, hostCrashed, crashCount>>

WorkerConfirmPlaced ==
    /\ ~hostCrashed
    /\ workerPc = "awaiting_confirm"
    /\ intentState = "committing"
    /\ attemptRes' = "committed"
    /\ authState' = "committed"
    /\ intentState' = "committed"
    /\ secretsInDom' = FALSE
    /\ workerPc' = "idle"
    /\ IF intentCancel = "cancel_requested" THEN intentCancel' = "cancelled" ELSE UNCHANGED intentCancel
    /\ IF jobCancel = "cancel_requested" THEN jobCancel' = "cancelled" ELSE UNCHANGED jobCancel
    /\ UNCHANGED <<approvalMode, extState, extIdKnown, extEverApproved, instrumentMode,
                   checkoutLeft, checkoutLeftAtPress, cardTouchedChrome, lptExchanged,
                   siteBlocked, pressCount, fillCount, pollerSeen, hostCrashed, crashCount>>

WorkerMerchantDeclines ==
    /\ ~hostCrashed
    /\ workerPc = "awaiting_confirm"
    /\ intentState = "committing"
    /\ attemptRes' = "not_committed"
    /\ authState' = "revoked"
    /\ secretsInDom' = FALSE
    /\ intentState' = IF FixRevokingOutbox /\ extState \notin {"none", "cancelled", "declined", "expired"}
                         THEN "revoking"
                         ELSE "aborted"
    /\ workerPc' = "idle"
    /\ IF intentCancel = "cancel_requested" THEN intentCancel' = "cancelled" ELSE UNCHANGED intentCancel
    /\ IF jobCancel = "cancel_requested" THEN jobCancel' = "cancelled" ELSE UNCHANGED jobCancel
    /\ UNCHANGED <<approvalMode, extState, extIdKnown, extEverApproved, instrumentMode,
                   checkoutLeft, checkoutLeftAtPress, cardTouchedChrome, lptExchanged,
                   siteBlocked, pressCount, fillCount, pollerSeen, hostCrashed, crashCount>>

WorkerUnconfirmed ==
    /\ ~hostCrashed
    /\ workerPc = "awaiting_confirm"
    /\ intentState = "committing"
    /\ authState' = "unknown"
    /\ intentState' = "unconfirmed"
    /\ siteBlocked' = TRUE
    /\ secretsInDom' = FALSE
    /\ workerPc' = "idle"
    /\ IF intentCancel = "cancel_requested" THEN intentCancel' = "cancelled" ELSE UNCHANGED intentCancel
    /\ IF jobCancel = "cancel_requested" THEN jobCancel' = "cancelled" ELSE UNCHANGED jobCancel
    /\ UNCHANGED <<approvalMode, attemptRes, extState, extIdKnown, extEverApproved,
                   instrumentMode, checkoutLeft, checkoutLeftAtPress, cardTouchedChrome,
                   lptExchanged, pressCount, fillCount, pollerSeen, hostCrashed, crashCount>>

\* ------------------------------------------------------------------
\* 5. Post-unconfirmed reconciliation via record_purchase_outcome
\* ------------------------------------------------------------------
ReconcilePlaced ==
    /\ ~hostCrashed
    /\ intentState = "unconfirmed"
    /\ attemptRes' = "committed"
    /\ authState' = "committed"
    /\ intentState' = "committed"
    /\ siteBlocked' = FALSE
    /\ UNCHANGED <<approvalMode, intentCancel, jobCancel, extState, extIdKnown, extEverApproved,
                   instrumentMode, checkoutLeft, checkoutLeftAtPress, secretsInDom,
                   cardTouchedChrome, lptExchanged, pressCount, fillCount, pollerSeen, workerPc,
                   hostCrashed, crashCount>>

ReconcileNotPlaced ==
    /\ ~hostCrashed
    /\ intentState = "unconfirmed"
    /\ attemptRes' = "reconciled_not_placed"
    /\ authState' = "revoked"
    /\ siteBlocked' = FALSE
    /\ intentState' = IF FixRevokingOutbox /\ extState \notin {"none", "cancelled", "declined", "expired"}
                         THEN "revoking"
                         ELSE "aborted"
    /\ UNCHANGED <<approvalMode, intentCancel, jobCancel, extState, extIdKnown, extEverApproved,
                   instrumentMode, checkoutLeft, checkoutLeftAtPress, secretsInDom,
                   cardTouchedChrome, lptExchanged, pressCount, fillCount, pollerSeen, workerPc,
                   hostCrashed, crashCount>>

\* ------------------------------------------------------------------
\* 6. Cancellation: Intent-only (DM Cancel / Connector Disconnect) vs Job Cancel
\* ------------------------------------------------------------------
CancelIntentRequested ==
    /\ ~hostCrashed
    /\ intentCancel = "live"
    /\ intentState \in {"creating", "awaiting_approval", "requires_action", "approved_ready", "issuing", "committing"}
    /\ IF intentState \in {"creating", "issuing", "committing"}
          THEN /\ intentCancel' = "cancel_requested"
               /\ UNCHANGED <<intentState, authState>>
          ELSE /\ intentCancel' = "cancelled"
               /\ IF authState = "live" THEN authState' = "revoked" ELSE UNCHANGED authState
               /\ intentState' = IF FixRevokingOutbox /\ extState \notin {"none", "cancelled", "declined", "expired"}
                                    THEN "revoking"
                                    ELSE "aborted"
    /\ UNCHANGED <<approvalMode, attemptRes, jobCancel, extState, extIdKnown, extEverApproved,
                   instrumentMode, checkoutLeft, checkoutLeftAtPress, secretsInDom,
                   cardTouchedChrome, lptExchanged, siteBlocked, pressCount, fillCount,
                   pollerSeen, workerPc, hostCrashed, crashCount>>

CancelJobRequested ==
    /\ ~hostCrashed
    /\ jobCancel = "live"
    /\ intentState \in {"creating", "awaiting_approval", "requires_action", "approved_ready", "issuing", "committing"}
    /\ IF intentState \in {"creating", "issuing", "committing"}
          THEN /\ jobCancel' = "cancel_requested"
               /\ UNCHANGED <<intentState, authState>>
          ELSE /\ jobCancel' = "cancelled"
               /\ IF authState = "live" THEN authState' = "revoked" ELSE UNCHANGED authState
               /\ intentState' = IF FixRevokingOutbox /\ extState \notin {"none", "cancelled", "declined", "expired"}
                                    THEN "revoking"
                                    ELSE "aborted"
    /\ UNCHANGED <<approvalMode, attemptRes, intentCancel, extState, extIdKnown, extEverApproved,
                   instrumentMode, checkoutLeft, checkoutLeftAtPress, secretsInDom,
                   cardTouchedChrome, lptExchanged, siteBlocked, pressCount, fillCount,
                   pollerSeen, workerPc, hostCrashed, crashCount>>

\* ------------------------------------------------------------------
\* 7. Sweeper / Revoking Outbox (retries cancelAuthorization until confirmed)
\* ------------------------------------------------------------------
SweepRevokeProvider ==
    /\ ~hostCrashed
    /\ intentState = "revoking"
    /\ IF extState \in {"pending", "requires_action", "approved"}
          THEN extState' = "cancelled"
          ELSE UNCHANGED extState
    /\ intentState' = "aborted"
    /\ UNCHANGED <<approvalMode, authState, attemptRes, intentCancel, jobCancel, extIdKnown,
                   extEverApproved, instrumentMode, checkoutLeft, checkoutLeftAtPress,
                   secretsInDom, cardTouchedChrome, lptExchanged, siteBlocked, pressCount,
                   fillCount, pollerSeen, workerPc, hostCrashed, crashCount>>

\* ------------------------------------------------------------------
\* 8. Host Crash & Startup Recovery
\* ------------------------------------------------------------------
HostCrash ==
    /\ ~hostCrashed
    /\ crashCount < 1
    /\ intentState \in {"creating", "awaiting_approval", "requires_action", "approved_ready", "issuing", "committing", "revoking"}
    /\ hostCrashed' = TRUE
    /\ crashCount' = crashCount + 1
    /\ workerPc' = "idle"
    /\ pollerSeen' = "none"
    /\ UNCHANGED <<intentState, approvalMode, authState, attemptRes, intentCancel, jobCancel,
                   extState, extIdKnown, extEverApproved, instrumentMode, checkoutLeft,
                   checkoutLeftAtPress, secretsInDom, cardTouchedChrome, lptExchanged,
                   siteBlocked, pressCount, fillCount>>

StartupRecovery ==
    /\ hostCrashed
    /\ hostCrashed' = FALSE
    /\ secretsInDom' = FALSE
    /\ CASE intentState = "creating" ->
              IF FixCreatingOrphanLookup /\ extState \notin {"none", "cancelled", "declined", "expired"}
                 THEN /\ intentState' = "revoking"
                      /\ extIdKnown' = TRUE
                      /\ IF intentCancel = "cancel_requested" THEN intentCancel' = "cancelled" ELSE UNCHANGED intentCancel
                      /\ IF jobCancel = "cancel_requested" THEN jobCancel' = "cancelled" ELSE UNCHANGED jobCancel
                      /\ UNCHANGED <<authState, attemptRes, siteBlocked>>
                 ELSE /\ intentState' = "aborted"
                      /\ IF intentCancel = "cancel_requested" THEN intentCancel' = "cancelled" ELSE UNCHANGED intentCancel
                      /\ IF jobCancel = "cancel_requested" THEN jobCancel' = "cancelled" ELSE UNCHANGED jobCancel
                      /\ UNCHANGED <<authState, attemptRes, siteBlocked, extIdKnown>>
         [] intentState = "issuing" ->
              /\ authState' = "revoked"
              /\ IF FixRevokingOutbox /\ (extIdKnown \/ FixCreatingOrphanLookup) /\ extState \notin {"none", "cancelled", "declined", "expired"}
                    THEN /\ intentState' = "revoking"
                         /\ extIdKnown' = TRUE
                    ELSE /\ intentState' = "aborted"
                         /\ UNCHANGED extIdKnown
              /\ IF intentCancel = "cancel_requested" THEN intentCancel' = "cancelled" ELSE UNCHANGED intentCancel
              /\ IF jobCancel = "cancel_requested" THEN jobCancel' = "cancelled" ELSE UNCHANGED jobCancel
              /\ UNCHANGED <<attemptRes, siteBlocked>>
         [] intentState = "committing" ->
              /\ authState' = "unknown"
              /\ intentState' = "unconfirmed"
              /\ siteBlocked' = TRUE
              /\ IF intentCancel = "cancel_requested" THEN intentCancel' = "cancelled" ELSE UNCHANGED intentCancel
              /\ IF jobCancel = "cancel_requested" THEN jobCancel' = "cancelled" ELSE UNCHANGED jobCancel
              /\ UNCHANGED <<attemptRes, extIdKnown>>
         [] OTHER ->
              UNCHANGED <<intentState, authState, attemptRes, intentCancel, jobCancel, siteBlocked, extIdKnown>>
    /\ UNCHANGED <<approvalMode, extState, extEverApproved, instrumentMode, checkoutLeft,
                   checkoutLeftAtPress, cardTouchedChrome, lptExchanged, pressCount,
                   fillCount, pollerSeen, workerPc, crashCount>>

\* ------------------------------------------------------------------
\* Specification & Fairness
\* ------------------------------------------------------------------
Terminal == intentState \in {"committed", "aborted"} /\ ~hostCrashed /\ workerPc = "idle"

Next ==
    \/ \E m \in {"card", "lpt"} : StartCreateExternal(m)
    \/ StartHostCard
    \/ PrincipalApprovesHostCard
    \/ ProviderCreateAccepts
    \/ FinishCreateSuccess
    \/ FinishCreateFailed
    \/ PrincipalApprovesInProvider
    \/ PrincipalDeclinesInProvider
    \/ ProviderRequestExpires
    \/ HostCardExpires
    \/ ProviderStepUpRequired
    \/ CheckoutLeavesApprovedMerchant
    \/ PollerRead
    \/ PollerApply
    \/ WorkerClaimCommit
    \/ WorkerReverify1
    \/ HostCardProviderCreatesInIssuing
    \/ WorkerIssueSucceeds
    \/ WorkerIssueOrLptFails
    \/ WorkerBeginCommit
    \/ WorkerFillAndPressSucceeds
    \/ WorkerFillFailsBeforePress
    \/ WorkerConfirmPlaced
    \/ WorkerMerchantDeclines
    \/ WorkerUnconfirmed
    \/ ReconcilePlaced
    \/ ReconcileNotPlaced
    \/ CancelIntentRequested
    \/ CancelJobRequested
    \/ SweepRevokeProvider
    \/ HostCrash
    \/ StartupRecovery
    \/ (Terminal /\ UNCHANGED vars)

Fairness ==
    /\ WF_vars(StartupRecovery)
    /\ WF_vars(SweepRevokeProvider)
    /\ WF_vars(FinishCreateSuccess \/ FinishCreateFailed)
    /\ WF_vars(ProviderCreateAccepts \/ FinishCreateFailed)
    /\ WF_vars(PollerRead)
    /\ WF_vars(PollerApply)
    /\ WF_vars(WorkerClaimCommit)
    /\ WF_vars(WorkerReverify1)
    /\ WF_vars(HostCardProviderCreatesInIssuing \/ WorkerIssueOrLptFails)
    /\ WF_vars(WorkerIssueSucceeds \/ WorkerIssueOrLptFails)
    /\ WF_vars(WorkerBeginCommit)
    /\ WF_vars(WorkerFillAndPressSucceeds \/ WorkerFillFailsBeforePress)
    /\ WF_vars(WorkerConfirmPlaced \/ WorkerMerchantDeclines \/ WorkerUnconfirmed)
    /\ WF_vars(ProviderRequestExpires)
    /\ WF_vars(HostCardExpires)

Spec == Init /\ [][Next]_vars /\ Fairness

\* ------------------------------------------------------------------
\* Safety Invariants
\* ------------------------------------------------------------------
TypeOK ==
    /\ intentState \in IntentStates
    /\ approvalMode \in ApprovalModes
    /\ authState \in AuthStates
    /\ attemptRes \in AttemptStates
    /\ intentCancel \in CancelStates
    /\ jobCancel \in CancelStates
    /\ extState \in ExtStates
    /\ extIdKnown \in BOOLEAN
    /\ extEverApproved \in BOOLEAN
    /\ instrumentMode \in {"none", "card", "lpt"}
    /\ checkoutLeft \in BOOLEAN
    /\ checkoutLeftAtPress \in BOOLEAN
    /\ secretsInDom \in BOOLEAN
    /\ cardTouchedChrome \in BOOLEAN
    /\ lptExchanged \in BOOLEAN
    /\ siteBlocked \in BOOLEAN
    /\ pressCount \in 0..2
    /\ fillCount \in 0..2
    /\ pollerSeen \in ExtStates
    /\ workerPc \in WorkerPcs
    /\ hostCrashed \in BOOLEAN
    /\ crashCount \in 0..1

SingleCommitAtMostOnce == pressCount <= 1

NoFillWithoutApproval == fillCount > 0 => extEverApproved

NoPressOffApprovedCheckout == pressCount > 0 => ~checkoutLeftAtPress

BeginBeforeCardChromeFill == cardTouchedChrome => attemptRes /= "none"

NoLeakedLiveExternalAuthOnAborted ==
    intentState = "aborted" => extState \in {"none", "cancelled", "declined", "expired"}

SiteBlockedWhenUnconfirmed ==
    intentState = "unconfirmed" => siteBlocked

CancellationWaitsForInFlightCommit ==
    (jobCancel = "cancelled" \/ intentCancel = "cancelled") => intentState \notin {"creating", "issuing", "committing"}

SecretsClearedWhenSettled ==
    (intentState \in {"committed", "aborted", "unconfirmed"} /\ ~hostCrashed) => ~secretsInDom

NoCommitIfAlreadyCancelled ==
    ((jobCancel = "cancelled" \/ intentCancel = "cancelled") /\ pressCount = 0) => intentState \notin {"approved_ready", "issuing", "committing"}

PollerNeverTouchesHostCard ==
    approvalMode = "host_card" => pollerSeen = "none"

EventuallySettled == (intentState /= "none") ~> (intentState \in {"committed", "aborted", "unconfirmed"})

\* Vacuity / Reachability checks
NeverCardCommitted == ~(intentState = "committed" /\ approvalMode = "external" /\ instrumentMode = "card")
NeverLptCommitted == ~(intentState = "committed" /\ approvalMode = "external" /\ instrumentMode = "lpt")
NeverHostCardCommitted == ~(intentState = "committed" /\ approvalMode = "host_card")
NeverAborted == intentState /= "aborted"
NeverUnconfirmed == intentState /= "unconfirmed"
NeverRequiresAction == intentState /= "requires_action"
NeverReconciledNotPlacedRevoked == ~(intentState = "revoking" /\ attemptRes = "reconciled_not_placed" /\ pressCount = 1)
====
