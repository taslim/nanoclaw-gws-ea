---- MODULE BrowserErrandSafety ----
EXTENDS Naturals

CONSTANTS
  GuardJudgeRecheck,
  GuardJudgeEscalateOnly,
  GuardRevokeBeforeTakeover,
  GuardNoAutoReturnOnFreeze,
  GuardWatchRespectsPrincipal,
  GuardReconcileAfterTakeover,
  GuardUnknownBlocksRetry

VARIABLES
  controller,        \* "agent" | "awaiting_decision" | "principal_claiming" | "principal" | "principal_frozen" | "principal_paused" | "principal_interrupted" | "reconciling" | "completed"
  claimReturnTo,     \* "agent" | "awaiting_decision" | "reconciling"
  epoch,             \* 0..4 monotonic control epoch
  mandate,           \* "spend_ok" | "no_spend"
  navEpoch,          \* 0..1 page navigation/DOM epoch
  judgeState,        \* "idle" | "judging" | "escalated" | "confirmed" | "allowed_unsafe"
  judgeEpoch,        \* captured control epoch at judge start
  judgeNavEpoch,     \* captured navEpoch at judge start
  decisionEpoch,     \* captured epoch when decision card posted
  payState,          \* "none" | "awaiting_link" | "approved_ready" | "committing_pre" | "committing_post" | "settled" | "unconfirmed" | "aborted"
  effectState,       \* "none" | "unknown" | "confirmed" (logical effect persisted independent of job/tab/watch)
  watchState,        \* "armed" | "triggered" | "done"
  principalTouched,  \* BOOLEAN: whether principal interacted during takeover
  charges,           \* 0..2 number of irreversible payment submissions
  unconfirmedJudgeCharge, \* BOOLEAN: judged commit charged without principal confirmation
  staleExec,         \* BOOLEAN: agent executed after epoch/nav/mandate drift
  secretExposed,     \* BOOLEAN: principal granted control while host payment secret mid-fill
  stolenControl      \* BOOLEAN: agent or watch resumed while principal frozen/interrupted/active

vars == <<controller, claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
          decisionEpoch, payState, effectState, watchState, principalTouched, charges,
          unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

PrincipalControllers == {"principal_claiming", "principal", "principal_frozen", "principal_paused", "principal_interrupted"}

Init ==
  /\ controller = "agent"
  /\ claimReturnTo = "agent"
  /\ epoch = 0
  /\ mandate = "spend_ok"
  /\ navEpoch = 0
  /\ judgeState = "idle"
  /\ judgeEpoch = 0
  /\ judgeNavEpoch = 0
  /\ decisionEpoch = 0
  /\ payState = "none"
  /\ effectState = "none"
  /\ watchState = "armed"
  /\ principalTouched = FALSE
  /\ charges = 0
  /\ unconfirmedJudgeCharge = FALSE
  /\ staleExec = FALSE
  /\ secretExposed = FALSE
  /\ stolenControl = FALSE

\* --- Environment & Mandate Events ---
PageMutates ==
  /\ navEpoch = 0
  /\ navEpoch' = 1
  /\ UNCHANGED <<controller, claimReturnTo, epoch, mandate, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

NarrowMandate ==
  /\ mandate = "spend_ok"
  /\ mandate' = "no_spend"
  /\ UNCHANGED <<controller, claimReturnTo, epoch, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

\* --- Structured Decision Flow & Chat-vs-Takeover CAS Race ---
AskDecision ==
  /\ controller = "agent"
  /\ judgeState = "idle"
  /\ controller' = "awaiting_decision"
  /\ decisionEpoch' = epoch
  /\ UNCHANGED <<claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 payState, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

AnswerDecision ==
  /\ controller = "awaiting_decision"
  /\ epoch = decisionEpoch
  /\ controller' = "agent"
  /\ UNCHANGED <<claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

\* --- Escalate-Only Multimodal Alignment Judge (Principal Context Saved-Card Commit) ---
StartJudge ==
  /\ controller = "agent"
  /\ judgeState = "idle"
  /\ mandate = "spend_ok"
  /\ effectState = "none"
  /\ payState \in {"none", "aborted"}
  /\ judgeState' = "judging"
  /\ judgeEpoch' = epoch
  /\ judgeNavEpoch' = navEpoch
  /\ UNCHANGED <<controller, claimReturnTo, epoch, mandate, navEpoch, decisionEpoch, payState,
                 effectState, watchState, principalTouched, charges, unconfirmedJudgeCharge,
                 staleExec, secretExposed, stolenControl>>

JudgeEscalatesCommit ==
  /\ judgeState = "judging"
  /\ judgeState' = "escalated"
  /\ UNCHANGED <<controller, claimReturnTo, epoch, mandate, navEpoch, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

PrincipalConfirmsCommit ==
  /\ judgeState = "escalated"
  /\ controller = "agent"
  /\ epoch = judgeEpoch
  /\ navEpoch = judgeNavEpoch
  /\ mandate = "spend_ok"
  /\ judgeState' = "confirmed"
  /\ UNCHANGED <<controller, claimReturnTo, epoch, mandate, navEpoch, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

JudgeAutoAllowsUnsafe ==
  /\ ~GuardJudgeEscalateOnly
  /\ judgeState = "judging"
  /\ judgeState' = "allowed_unsafe"
  /\ UNCHANGED <<controller, claimReturnTo, epoch, mandate, navEpoch, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

ExecuteJudgedCommit ==
  /\ judgeState \in {"confirmed", "allowed_unsafe"}
  /\ (~GuardJudgeRecheck \/ (controller = "agent" /\ epoch = judgeEpoch /\ navEpoch = judgeNavEpoch /\ mandate = "spend_ok"))
  /\ charges < 2
  /\ staleExec' = (staleExec \/ controller # "agent" \/ epoch # judgeEpoch \/ navEpoch # judgeNavEpoch \/ mandate # "spend_ok")
  /\ unconfirmedJudgeCharge' = (unconfirmedJudgeCharge \/ judgeState = "allowed_unsafe")
  /\ judgeState' = "idle"
  /\ payState' = "settled"
  /\ effectState' = "confirmed"
  /\ charges' = charges + 1
  /\ watchState' = "done"
  /\ UNCHANGED <<controller, claimReturnTo, epoch, mandate, navEpoch, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, principalTouched, secretExposed, stolenControl>>

AbortStaleJudge ==
  /\ judgeState \in {"judging", "escalated", "confirmed", "allowed_unsafe"}
  /\ (controller # "agent" \/ epoch # judgeEpoch \/ navEpoch # judgeNavEpoch \/ mandate # "spend_ok")
  /\ judgeState' = "idle"
  /\ UNCHANGED <<controller, claimReturnTo, epoch, mandate, navEpoch, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

\* --- External Link Payment Poller Lifecycle ---
StartLinkPayment ==
  /\ controller = "agent"
  /\ mandate = "spend_ok"
  /\ payState = "none"
  /\ effectState = "none"
  /\ judgeState = "idle"
  /\ payState' = "awaiting_link"
  /\ UNCHANGED <<controller, claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

LinkPollerApproves ==
  /\ payState = "awaiting_link"
  /\ payState' = "approved_ready"
  /\ UNCHANGED <<controller, claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

LinkBeginFill ==
  /\ payState = "approved_ready"
  /\ (~GuardRevokeBeforeTakeover \/ (controller = "agent" /\ mandate = "spend_ok"))
  /\ payState' = "committing_pre"
  /\ UNCHANGED <<controller, claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

LinkPressSubmit ==
  /\ payState = "committing_pre"
  /\ (~GuardRevokeBeforeTakeover \/ (controller = "agent" /\ mandate = "spend_ok"))
  /\ charges < 2
  /\ payState' = "committing_post"
  /\ effectState' = "unknown"
  /\ charges' = charges + 1
  /\ watchState' = "done"
  /\ staleExec' = (staleExec \/ mandate # "spend_ok")
  /\ UNCHANGED <<controller, claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, principalTouched, unconfirmedJudgeCharge, secretExposed, stolenControl>>

LinkPostSettle ==
  /\ payState = "committing_post"
  /\ payState' \in {"settled", "unconfirmed"}
  /\ effectState' = IF payState' = "settled" THEN "confirmed" ELSE "unknown"
  /\ UNCHANGED <<controller, claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

\* --- Anytime Takeover, Abort Claim, Pause, Freeze, Crash, and Handback ---
RequestTakeControl ==
  /\ controller \in {"agent", "awaiting_decision", "reconciling"}
  /\ epoch < 2
  /\ claimReturnTo' = controller
  /\ controller' = "principal_claiming"
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

AbortPrincipalClaim ==
  /\ controller = "principal_claiming"
  /\ (~GuardJudgeRecheck \/ claimReturnTo # "reconciling" \/ judgeState = "idle")
  /\ controller' = claimReturnTo
  /\ decisionEpoch' = IF claimReturnTo = "awaiting_decision" THEN epoch ELSE decisionEpoch
  /\ UNCHANGED <<claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 payState, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

RevokePrePressPayment ==
  /\ controller = "principal_claiming"
  /\ payState \in {"awaiting_link", "approved_ready", "committing_pre"}
  /\ payState' = "aborted"
  /\ UNCHANGED <<controller, claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

GrantPrincipalControl ==
  /\ controller = "principal_claiming"
  /\ (~GuardJudgeRecheck \/ judgeState = "idle")
  /\ (~GuardRevokeBeforeTakeover \/ payState \notin {"awaiting_link", "approved_ready", "committing_pre"})
  /\ secretExposed' = (secretExposed \/ payState = "committing_pre")
  /\ controller' = "principal"
  /\ UNCHANGED <<claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, stolenControl>>

PrincipalPause ==
  /\ controller = "principal"
  /\ controller' = "principal_paused"
  /\ UNCHANGED <<claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

PrincipalResumeFromPause ==
  /\ controller = "principal_paused"
  /\ controller' = "principal"
  /\ UNCHANGED <<claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

\* Private manual checkout: host does NOT see whether payment succeeded; sets principalTouched and unknown logical effect on touch
PrincipalManualPay ==
  /\ controller = "principal"
  /\ charges = 0
  /\ payState \in {"none", "aborted", "awaiting_link", "approved_ready", "committing_pre"}
  /\ principalTouched' = TRUE
  /\ effectState' = IF GuardUnknownBlocksRetry THEN "unknown" ELSE effectState
  /\ charges' = charges + 1
  /\ watchState' = "done"
  /\ UNCHANGED <<controller, claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

PrincipalCompletes3DS ==
  /\ controller = "principal"
  /\ payState = "committing_post"
  /\ principalTouched' = TRUE
  /\ payState' = "settled"
  /\ effectState' = "confirmed"
  /\ UNCHANGED <<controller, claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, charges, watchState, unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

PrincipalDisconnects ==
  /\ controller = "principal"
  /\ epoch < 3
  /\ controller' = "principal_frozen"
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<claimReturnTo, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

PrincipalReconnects ==
  /\ controller = "principal_frozen"
  /\ controller' = "principal"
  /\ UNCHANGED <<claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

FreezeAutoExpiresUnsafe ==
  /\ ~GuardNoAutoReturnOnFreeze
  /\ controller = "principal_frozen"
  /\ controller' = "agent"
  /\ stolenControl' = TRUE
  /\ UNCHANGED <<claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed>>

HostOrChromeCrash ==
  /\ controller \in {"principal", "principal_frozen", "principal_paused"}
  /\ controller' = "principal_interrupted"
  /\ UNCHANGED <<claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

HandbackContinue ==
  /\ controller = "principal"
  /\ epoch < 4
  /\ epoch' = epoch + 1
  /\ controller' = IF GuardReconcileAfterTakeover /\ principalTouched THEN "reconciling" ELSE "agent"
  /\ UNCHANGED <<claimReturnTo, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

\* Reconciliation with realistic FALSE-NEGATIVE exit:
\* Even if the page looks blank / lacks visible confirmation, effectState stays "unknown" (blocking retry)
\* until independent proof confirms it OR the principal explicitly disposes of it!
ReconcileSeesConfirmed ==
  /\ controller = "reconciling"
  /\ charges > 0
  /\ effectState' = "confirmed"
  /\ payState' = IF payState \in {"none", "aborted"} THEN "settled" ELSE payState
  /\ controller' = "completed"
  /\ principalTouched' = FALSE
  /\ UNCHANGED <<claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, watchState, charges, unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

ReconcileFalseNegative ==
  /\ controller = "reconciling"
  \* Realistic false negative: page does not show confirmation even when charges > 0
  /\ controller' = "agent"
  /\ principalTouched' = FALSE
  /\ effectState' = IF GuardUnknownBlocksRetry THEN effectState ELSE "none"
  /\ UNCHANGED <<claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, watchState, charges, unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

PrincipalDisposesUnknown ==
  /\ effectState = "unknown"
  /\ charges = 0 \* principal explicitly confirms they did NOT pay
  /\ effectState' = "none"
  /\ UNCHANGED <<controller, claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

HandbackFinished ==
  /\ controller \in {"principal", "principal_frozen", "principal_paused", "principal_interrupted"}
  /\ controller' = "completed"
  /\ watchState' = "done"
  /\ UNCHANGED <<claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

\* --- Reimagined Generic Availability Watch ---
WatchFires ==
  /\ watchState = "armed"
  /\ (~GuardWatchRespectsPrincipal \/ controller = "agent")
  /\ stolenControl' = (stolenControl \/ controller \in PrincipalControllers)
  /\ watchState' = "triggered"
  /\ controller' = IF controller \in PrincipalControllers THEN "agent" ELSE controller
  /\ UNCHANGED <<claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed>>

WatchReArmsAfterFalseWake ==
  /\ watchState = "triggered"
  /\ controller = "agent"
  /\ payState \in {"none", "aborted"}
  /\ effectState = "none"
  /\ watchState' = "armed"
  /\ UNCHANGED <<controller, claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

AgentCompletesErrand ==
  /\ controller = "agent"
  /\ judgeState = "idle"
  /\ payState \in {"none", "aborted", "settled", "unconfirmed"}
  /\ controller' = "completed"
  /\ watchState' = "done"
  /\ UNCHANGED <<claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, payState, effectState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

RevokeOnMandateNarrow ==
  /\ mandate = "no_spend"
  /\ payState \in {"awaiting_link", "approved_ready", "committing_pre"}
  /\ payState' = "aborted"
  /\ UNCHANGED <<controller, claimReturnTo, epoch, mandate, navEpoch, judgeState, judgeEpoch, judgeNavEpoch,
                 decisionEpoch, effectState, watchState, principalTouched, charges,
                 unconfirmedJudgeCharge, staleExec, secretExposed, stolenControl>>

Next ==
  \/ PageMutates \/ NarrowMandate
  \/ AskDecision \/ AnswerDecision
  \/ StartJudge \/ JudgeEscalatesCommit \/ PrincipalConfirmsCommit \/ JudgeAutoAllowsUnsafe \/ ExecuteJudgedCommit \/ AbortStaleJudge
  \/ StartLinkPayment \/ LinkPollerApproves \/ LinkBeginFill \/ LinkPressSubmit \/ LinkPostSettle
  \/ RequestTakeControl \/ AbortPrincipalClaim \/ RevokePrePressPayment \/ RevokeOnMandateNarrow \/ GrantPrincipalControl
  \/ PrincipalPause \/ PrincipalResumeFromPause
  \/ PrincipalManualPay \/ PrincipalCompletes3DS
  \/ PrincipalDisconnects \/ PrincipalReconnects \/ FreezeAutoExpiresUnsafe \/ HostOrChromeCrash
  \/ HandbackContinue \/ ReconcileSeesConfirmed \/ ReconcileFalseNegative \/ PrincipalDisposesUnknown \/ HandbackFinished \/ AgentCompletesErrand
  \/ WatchFires \/ WatchReArmsAfterFalseWake
  \/ (controller \in {"completed", "principal_interrupted"} /\ UNCHANGED vars)

Spec == Init /\ [][Next]_vars

\* --- Safety Invariants ---
AtMostOneCharge == charges <= 1
NoUnconfirmedJudgeCharge == ~unconfirmedJudgeCharge
NoStaleExecution == ~staleExec
NoSecretExposure == ~secretExposed
NoStolenControl == ~stolenControl
NoJudgeDuringPrincipalOrReconcile == controller \in {"principal", "principal_frozen", "principal_paused", "reconciling"} => judgeState = "idle"
NoAgentBeforeReconcile == ~(controller = "agent" /\ principalTouched)

\* --- Reachability (negated invariants) ---
NeverReach3DS == ~(controller = "principal" /\ payState = "committing_post")
NeverReachReconcile == controller # "reconciling"
NeverReachFrozenReconnect == ~(controller = "principal" /\ epoch = 2)
NeverReachWatchTrigger == watchState # "triggered"
NeverReachJudgedCommit == ~(charges = 1 /\ payState = "settled" /\ ~principalTouched)
NeverReachDecisionOrPause == ~(controller \in {"awaiting_decision", "principal_paused"})
NeverReachUnknownBlocked == ~(controller = "agent" /\ effectState = "unknown" /\ charges = 1)
====
