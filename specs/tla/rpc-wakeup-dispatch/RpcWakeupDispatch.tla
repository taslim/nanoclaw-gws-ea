---- MODULE RpcWakeupDispatch ----
EXTENDS Integers

CONSTANTS
  GuardMarkAfterAnswer,
  GuardAnswerIdempotent,
  GuardBarrierBeforeSerial,
  GuardPendingRedrain,
  GuardInflightDedup,
  GuardBoundedShutdown

Items == {"r1", "r2", "b1"}
\* r1: opt-in detached concurrent action (e.g., app_relay / parallel read)
\* r2: durable ANSWER_LATER action (e.g., browser / booking / artifact_share — marks delivered on durable acceptance)
\* b1: serial barrier row (e.g., email_send / chat / mutating cli_request)

VARIABLES
  outbox,                  \* [Items -> {"absent", "queued", "delivered"}]
  r1QueuedBeforeB1,        \* BOOLEAN: TRUE when r1 entered outbox before b1
  doorbell,                \* "idle" | "rung" | "dropped"
  drainState,              \* "idle" | "reading" | "draining"
  pendingRedrain,          \* BOOLEAN: doorbell arrived during active drain
  lateWakeDuringDrain,     \* BOOLEAN: a row was queued & doorbell arrived after current drain's snapshot
  snapshot,                \* SUBSET Items captured by current drain
  r1Exec,                  \* "idle" | "running" | "answered" (in-memory host state)
  r1Effects,               \* 0..2 number of times r1 handler ran
  r1ConcurrentDup,         \* BOOLEAN: safety violation flag (r1 launched twice concurrently)
  r1PostAnswerReplay,      \* BOOLEAN: safety violation flag (r1 handler re-executed after r1Answered)
  r1Answered,              \* BOOLEAN: durable action-resp-r1 in inbound.db
  r2Accepted,              \* BOOLEAN: durable worker queue accepted r2 (survives crash)
  r2Answered,              \* BOOLEAN: durable action-resp-r2 in inbound.db
  b1Executed,              \* BOOLEAN: serial barrier row executed
  b1OvertookR1,            \* BOOLEAN: safety violation flag
  r1PrematureMark,         \* BOOLEAN: safety violation flag
  r1StrandedAfterCrash,    \* BOOLEAN: safety violation flag
  shutdownStuck,           \* BOOLEAN: safety violation flag
  crashes,                 \* 0..1 bounded host restart count
  hostState,               \* "running" | "stopping" | "stopped"
  pollRecoveredDropped,    \* BOOLEAN: reachability witness
  redrainRan,              \* BOOLEAN: reachability witness
  r1ReplayedAfterCrash,    \* BOOLEAN: reachability witness (replay branch executed after crash)
  r2PendingAtCrash         \* BOOLEAN: reachability witness (r2 was accepted & unanswered when crash happened)

vars == <<outbox, r1QueuedBeforeB1, doorbell, drainState, pendingRedrain, lateWakeDuringDrain,
          snapshot, r1Exec, r1Effects, r1ConcurrentDup, r1PostAnswerReplay, r1Answered,
          r2Accepted, r2Answered, b1Executed, b1OvertookR1, r1PrematureMark,
          r1StrandedAfterCrash, shutdownStuck, crashes, hostState,
          pollRecoveredDropped, redrainRan, r1ReplayedAfterCrash, r2PendingAtCrash>>

Init ==
  /\ outbox = [i \in Items |-> "absent"]
  /\ r1QueuedBeforeB1 = FALSE
  /\ doorbell = "idle"
  /\ drainState = "idle"
  /\ pendingRedrain = FALSE
  /\ lateWakeDuringDrain = FALSE
  /\ snapshot = {}
  /\ r1Exec = "idle"
  /\ r1Effects = 0
  /\ r1ConcurrentDup = FALSE
  /\ r1PostAnswerReplay = FALSE
  /\ r1Answered = FALSE
  /\ r2Accepted = FALSE
  /\ r2Answered = FALSE
  /\ b1Executed = FALSE
  /\ b1OvertookR1 = FALSE
  /\ r1PrematureMark = FALSE
  /\ r1StrandedAfterCrash = FALSE
  /\ shutdownStuck = FALSE
  /\ crashes = 0
  /\ hostState = "running"
  /\ pollRecoveredDropped = FALSE
  /\ redrainRan = FALSE
  /\ r1ReplayedAfterCrash = FALSE
  /\ r2PendingAtCrash = FALSE

\* --- Container writes outbound rows and rings (or OS drops) /workspace/.wake/outbox ---

ContainerWrite(item, ringOk) ==
  /\ hostState = "running"
  /\ outbox[item] = "absent"
  /\ outbox' = [outbox EXCEPT ![item] = "queued"]
  /\ r1QueuedBeforeB1' =
       IF item = "r1" /\ outbox["b1"] = "absent" THEN TRUE ELSE r1QueuedBeforeB1
  /\ IF ringOk THEN
       IF drainState # "idle" THEN
         /\ doorbell' = "idle"
         /\ pendingRedrain' = IF GuardPendingRedrain THEN TRUE ELSE pendingRedrain
         /\ lateWakeDuringDrain' = TRUE
       ELSE
         /\ doorbell' = "rung"
         /\ UNCHANGED <<pendingRedrain, lateWakeDuringDrain>>
     ELSE
       /\ doorbell' = "dropped"
       /\ UNCHANGED <<pendingRedrain, lateWakeDuringDrain>>
  /\ UNCHANGED <<drainState, snapshot, r1Exec, r1Effects, r1ConcurrentDup, r1PostAnswerReplay, r1Answered, r2Accepted, r2Answered,
                 b1Executed, b1OvertookR1, r1PrematureMark, r1StrandedAfterCrash, shutdownStuck,
                 crashes, hostState, pollRecoveredDropped, redrainRan, r1ReplayedAfterCrash, r2PendingAtCrash>>

\* --- Host drain triggers: doorbell wake or 1s fallback poll floor ---

DoorbellStartDrain ==
  /\ hostState = "running"
  /\ drainState = "idle"
  /\ doorbell = "rung"
  /\ doorbell' = "idle"
  /\ drainState' = "reading"
  /\ UNCHANGED <<outbox, r1QueuedBeforeB1, pendingRedrain, lateWakeDuringDrain, snapshot,
                 r1Exec, r1Effects, r1ConcurrentDup, r1PostAnswerReplay, r1Answered, r2Accepted, r2Answered, b1Executed,
                 b1OvertookR1, r1PrematureMark, r1StrandedAfterCrash, shutdownStuck, crashes,
                 hostState, pollRecoveredDropped, redrainRan, r1ReplayedAfterCrash, r2PendingAtCrash>>

PollTickStartDrain ==
  /\ hostState = "running"
  /\ drainState = "idle"
  /\ \E i \in Items : outbox[i] = "queued"
  /\ pollRecoveredDropped' = IF doorbell = "dropped" THEN TRUE ELSE pollRecoveredDropped
  /\ doorbell' = "idle"
  /\ drainState' = "reading"
  /\ UNCHANGED <<outbox, r1QueuedBeforeB1, pendingRedrain, lateWakeDuringDrain, snapshot,
                 r1Exec, r1Effects, r1ConcurrentDup, r1PostAnswerReplay, r1Answered, r2Accepted, r2Answered, b1Executed,
                 b1OvertookR1, r1PrematureMark, r1StrandedAfterCrash, shutdownStuck, crashes,
                 hostState, redrainRan, r1ReplayedAfterCrash, r2PendingAtCrash>>

TakeDrainSnapshot ==
  /\ hostState = "running"
  /\ drainState = "reading"
  /\ snapshot' = {i \in Items : outbox[i] = "queued"}
  /\ drainState' = "draining"
  /\ lateWakeDuringDrain' = FALSE
  /\ UNCHANGED <<outbox, r1QueuedBeforeB1, doorbell, pendingRedrain,
                 r1Exec, r1Effects, r1ConcurrentDup, r1PostAnswerReplay, r1Answered, r2Accepted, r2Answered, b1Executed,
                 b1OvertookR1, r1PrematureMark, r1StrandedAfterCrash, shutdownStuck, crashes,
                 hostState, pollRecoveredDropped, redrainRan, r1ReplayedAfterCrash, r2PendingAtCrash>>

\* --- Detached concurrent action r1 (deferred markDelivered) ---

LaunchDetachedR1 ==
  /\ hostState = "running"
  /\ drainState = "draining"
  /\ "r1" \in snapshot
  /\ outbox["r1"] = "queued"
  /\ IF GuardInflightDedup THEN r1Exec = "idle" ELSE TRUE
  /\ snapshot' = snapshot \ {"r1"}
  /\ IF GuardAnswerIdempotent /\ r1Answered THEN
       \* Replay after crash between writeActionResponse and markDelivered:
       \* skip side effect and finish marking delivered immediately.
       /\ outbox' = [outbox EXCEPT !["r1"] = "delivered"]
       /\ r1ReplayedAfterCrash' = IF crashes > 0 THEN TRUE ELSE r1ReplayedAfterCrash
       /\ UNCHANGED <<r1Exec, r1Effects, r1ConcurrentDup, r1PostAnswerReplay, r1PrematureMark>>
     ELSE
       /\ r1ConcurrentDup' = IF r1Exec # "idle" THEN TRUE ELSE r1ConcurrentDup
       /\ r1PostAnswerReplay' = IF r1Answered THEN TRUE ELSE r1PostAnswerReplay
       /\ r1Exec' = "running"
       /\ r1Effects' = IF r1Effects < 2 THEN r1Effects + 1 ELSE 2
       /\ UNCHANGED r1ReplayedAfterCrash
       /\ IF GuardMarkAfterAnswer THEN
            /\ UNCHANGED <<outbox, r1PrematureMark>>
          ELSE
            \* Buggy premature markDelivered before writeActionResponse!
            /\ outbox' = [outbox EXCEPT !["r1"] = "delivered"]
            /\ r1PrematureMark' = TRUE
  /\ UNCHANGED <<r1QueuedBeforeB1, doorbell, drainState, pendingRedrain, lateWakeDuringDrain,
                 r1Answered, r2Accepted, r2Answered, b1Executed, b1OvertookR1,
                 r1StrandedAfterCrash, shutdownStuck, crashes, hostState,
                 pollRecoveredDropped, redrainRan, r2PendingAtCrash>>

SkipR1InSnapshot ==
  /\ hostState = "running"
  /\ drainState = "draining"
  /\ "r1" \in snapshot
  /\ (outbox["r1"] = "delivered" \/ (GuardInflightDedup /\ r1Exec # "idle"))
  /\ snapshot' = snapshot \ {"r1"}
  /\ UNCHANGED <<outbox, r1QueuedBeforeB1, doorbell, drainState, pendingRedrain, lateWakeDuringDrain,
                 r1Exec, r1Effects, r1ConcurrentDup, r1PostAnswerReplay, r1Answered, r2Accepted, r2Answered,
                 b1Executed, b1OvertookR1, r1PrematureMark, r1StrandedAfterCrash, shutdownStuck, crashes,
                 hostState, pollRecoveredDropped, redrainRan, r1ReplayedAfterCrash, r2PendingAtCrash>>

CompleteDetachedR1WriteAnswer ==
  /\ hostState \in {"running", "stopping"}
  /\ r1Exec = "running"
  /\ r1Answered' = TRUE
  /\ r1Exec' = "answered"
  /\ UNCHANGED <<outbox, r1QueuedBeforeB1, doorbell, drainState, pendingRedrain, lateWakeDuringDrain,
                 snapshot, r1Effects, r1ConcurrentDup, r1PostAnswerReplay, r2Accepted, r2Answered, b1Executed, b1OvertookR1,
                 r1PrematureMark, r1StrandedAfterCrash, shutdownStuck, crashes, hostState,
                 pollRecoveredDropped, redrainRan, r1ReplayedAfterCrash, r2PendingAtCrash>>

CompleteDetachedR1MarkDelivered ==
  /\ hostState \in {"running", "stopping"}
  /\ r1Exec = "answered"
  /\ outbox' = [outbox EXCEPT !["r1"] = "delivered"]
  /\ r1Exec' = "idle"
  /\ UNCHANGED <<r1QueuedBeforeB1, doorbell, drainState, pendingRedrain, lateWakeDuringDrain,
                 snapshot, r1Effects, r1ConcurrentDup, r1PostAnswerReplay, r1Answered, r2Accepted, r2Answered, b1Executed,
                 b1OvertookR1, r1PrematureMark, r1StrandedAfterCrash, shutdownStuck, crashes,
                 hostState, pollRecoveredDropped, redrainRan, r1ReplayedAfterCrash, r2PendingAtCrash>>

\* --- Durable ANSWER_LATER action r2 (marks delivered on durable queue acceptance) ---

AcceptDurableR2 ==
  /\ hostState = "running"
  /\ drainState = "draining"
  /\ "r2" \in snapshot
  /\ outbox["r2"] = "queued"
  /\ snapshot' = snapshot \ {"r2"}
  /\ r2Accepted' = TRUE
  /\ outbox' = [outbox EXCEPT !["r2"] = "delivered"]
  /\ UNCHANGED <<r1QueuedBeforeB1, doorbell, drainState, pendingRedrain, lateWakeDuringDrain,
                 r1Exec, r1Effects, r1ConcurrentDup, r1PostAnswerReplay, r1Answered, r2Answered, b1Executed, b1OvertookR1,
                 r1PrematureMark, r1StrandedAfterCrash, shutdownStuck, crashes, hostState,
                 pollRecoveredDropped, redrainRan, r1ReplayedAfterCrash, r2PendingAtCrash>>

FinishDurableR2Worker ==
  /\ hostState = "running"
  /\ r2Accepted = TRUE
  /\ r2Answered = FALSE
  /\ r2Answered' = TRUE
  /\ UNCHANGED <<outbox, r1QueuedBeforeB1, doorbell, drainState, pendingRedrain, lateWakeDuringDrain,
                 snapshot, r1Exec, r1Effects, r1ConcurrentDup, r1PostAnswerReplay, r1Answered, r2Accepted, b1Executed, b1OvertookR1,
                 r1PrematureMark, r1StrandedAfterCrash, shutdownStuck, crashes, hostState,
                 pollRecoveredDropped, redrainRan, r1ReplayedAfterCrash, r2PendingAtCrash>>

\* --- Serial barrier action b1 (chat / email_send / artifact_share / mutating cli_request) ---

ExecuteBarrierB1 ==
  /\ hostState = "running"
  /\ drainState = "draining"
  /\ "b1" \in snapshot
  /\ outbox["b1"] = "queued"
  \* Segment barrier: if r1 was queued before b1, wait until r1 is no longer in flight or queued.
  /\ IF GuardBarrierBeforeSerial THEN
       ~(r1QueuedBeforeB1 /\ (outbox["r1"] = "queued" \/ r1Exec # "idle"))
     ELSE
       TRUE
  /\ snapshot' = snapshot \ {"b1"}
  /\ outbox' = [outbox EXCEPT !["b1"] = "delivered"]
  /\ b1Executed' = TRUE
  /\ b1OvertookR1' =
       IF r1QueuedBeforeB1 /\ (outbox["r1"] # "delivered" \/ ~r1Answered) THEN TRUE ELSE b1OvertookR1
  /\ UNCHANGED <<r1QueuedBeforeB1, doorbell, drainState, pendingRedrain, lateWakeDuringDrain,
                 r1Exec, r1Effects, r1ConcurrentDup, r1PostAnswerReplay, r1Answered, r2Accepted, r2Answered,
                 r1PrematureMark, r1StrandedAfterCrash, shutdownStuck, crashes, hostState,
                 pollRecoveredDropped, redrainRan, r1ReplayedAfterCrash, r2PendingAtCrash>>

\* --- Drain completion & immediate pendingRedrain ---

FinishDrain ==
  /\ hostState = "running"
  /\ drainState = "draining"
  /\ snapshot = {}
  /\ IF pendingRedrain THEN
       /\ pendingRedrain' = FALSE
       /\ drainState' = "reading"
       /\ redrainRan' = TRUE
     ELSE
       /\ drainState' = "idle"
       /\ UNCHANGED <<pendingRedrain, redrainRan>>
  /\ UNCHANGED <<outbox, r1QueuedBeforeB1, doorbell, lateWakeDuringDrain, snapshot,
                 r1Exec, r1Effects, r1ConcurrentDup, r1PostAnswerReplay, r1Answered, r2Accepted, r2Answered, b1Executed,
                 b1OvertookR1, r1PrematureMark, r1StrandedAfterCrash, shutdownStuck, crashes,
                 hostState, pollRecoveredDropped, r1ReplayedAfterCrash, r2PendingAtCrash>>

\* --- Host crash & restart (wipes in-memory state; durable outbox/inbound/r2Accepted survive) ---

HostCrashRestart ==
  /\ hostState = "running"
  /\ crashes < 1
  /\ (r1Exec # "idle" \/ drainState # "idle" \/ r2Accepted)
  /\ crashes' = crashes + 1
  /\ r1StrandedAfterCrash' =
       IF r1Exec = "running" /\ outbox["r1"] = "delivered" /\ ~r1Answered THEN TRUE ELSE r1StrandedAfterCrash
  /\ r2PendingAtCrash' = IF r2Accepted /\ ~r2Answered THEN TRUE ELSE r2PendingAtCrash
  /\ drainState' = "idle"
  /\ pendingRedrain' = FALSE
  /\ lateWakeDuringDrain' = FALSE
  /\ snapshot' = {}
  /\ r1Exec' = "idle"
  /\ doorbell' = "idle"
  /\ UNCHANGED <<outbox, r1QueuedBeforeB1, r1Effects, r1ConcurrentDup, r1PostAnswerReplay, r1Answered, r2Accepted, r2Answered,
                 b1Executed, b1OvertookR1, r1PrematureMark, shutdownStuck, hostState,
                 pollRecoveredDropped, redrainRan, r1ReplayedAfterCrash>>

\* --- Graceful shutdown (stopDeliveryPolls bounded by STOP_WAIT_MS) ---

BeginShutdown ==
  /\ hostState = "running"
  /\ (r1Exec = "running" \/ (outbox["r1"] = "delivered" /\ outbox["b1"] = "delivered"))
  /\ hostState' = "stopping"
  /\ UNCHANGED <<outbox, r1QueuedBeforeB1, doorbell, drainState, pendingRedrain, lateWakeDuringDrain,
                 snapshot, r1Exec, r1Effects, r1ConcurrentDup, r1PostAnswerReplay, r1Answered, r2Accepted, r2Answered, b1Executed,
                 b1OvertookR1, r1PrematureMark, r1StrandedAfterCrash, shutdownStuck, crashes,
                 pollRecoveredDropped, redrainRan, r1ReplayedAfterCrash, r2PendingAtCrash>>

CompleteShutdown ==
  /\ hostState = "stopping"
  /\ IF GuardBoundedShutdown THEN
       /\ hostState' = "stopped"
       /\ UNCHANGED shutdownStuck
     ELSE
       \* Without STOP_WAIT_MS bound, a hung detached action leaves shutdown stuck.
       /\ IF r1Exec = "running" THEN
            /\ shutdownStuck' = TRUE
            /\ UNCHANGED hostState
          ELSE
            /\ hostState' = "stopped"
            /\ UNCHANGED shutdownStuck
  /\ UNCHANGED <<outbox, r1QueuedBeforeB1, doorbell, drainState, pendingRedrain, lateWakeDuringDrain,
                 snapshot, r1Exec, r1Effects, r1ConcurrentDup, r1PostAnswerReplay, r1Answered, r2Accepted, r2Answered, b1Executed,
                 b1OvertookR1, r1PrematureMark, r1StrandedAfterCrash, crashes,
                 pollRecoveredDropped, redrainRan, r1ReplayedAfterCrash, r2PendingAtCrash>>

IdleTerminal ==
  /\ hostState = "stopped"
  /\ UNCHANGED vars

Next ==
  \/ \E item \in Items, ringOk \in {TRUE, FALSE} : ContainerWrite(item, ringOk)
  \/ DoorbellStartDrain
  \/ PollTickStartDrain
  \/ TakeDrainSnapshot
  \/ LaunchDetachedR1
  \/ SkipR1InSnapshot
  \/ CompleteDetachedR1WriteAnswer
  \/ CompleteDetachedR1MarkDelivered
  \/ AcceptDurableR2
  \/ FinishDurableR2Worker
  \/ ExecuteBarrierB1
  \/ FinishDrain
  \/ HostCrashRestart
  \/ BeginShutdown
  \/ CompleteShutdown
  \/ IdleTerminal

Spec == Init /\ [][Next]_vars

\* --- Safety Invariants ---

AtMostOnceSideEffectPerRequestId ==
  ~r1ConcurrentDup /\ ~r1PostAnswerReplay

MarkDeliveredNeverPrecedesWriteAnswerForDetached ==
  ~r1PrematureMark

BarrierNeverOvertakesPrecedingActions ==
  ~b1OvertookR1

NoStrandedRpcOnHostRestart ==
  ~r1StrandedAfterCrash

NoMissedImmediateRedrain ==
  ~(drainState = "idle" /\ lateWakeDuringDrain)

BoundedShutdownWait ==
  ~shutdownStuck

\* --- Reachability Witnesses (negated invariants for reach_*.cfg) ---

NeverReachPollRecoveredDropped ==
  ~(pollRecoveredDropped /\ outbox["r1"] = "delivered" /\ r1Answered)

NeverReachPendingRedrain ==
  ~redrainRan

NeverReachCrashReplayIdempotent ==
  ~(crashes = 1 /\ r1ReplayedAfterCrash /\ r1Answered /\ outbox["r1"] = "delivered" /\ r1Effects = 1)

NeverReachDurableR2SurvivesCrash ==
  ~(crashes = 1 /\ r2PendingAtCrash /\ r2Accepted /\ r2Answered /\ outbox["r2"] = "delivered")

NeverReachBoundedShutdownWithHungDetached ==
  ~(hostState = "stopped" /\ r1Exec = "running")

NeverReachFullOrderedPipeline ==
  ~(outbox["r1"] = "delivered" /\ r1Answered /\ b1Executed /\ outbox["b1"] = "delivered")

====
