---- MODULE WakeCloseLifecycle ----
EXTENDS Integers

CONSTANTS
  GuardWakeChecksSessionAndVeto,
  GuardStopAwaitsInflightWake,
  GuardTypingGeneration,
  GuardMoveHoldBeforeCutover

VARIABLES
  chatState,                 \* "connected" | "moving" | "job" | "declined"
  sourceSessionStatus,       \* "active" | "closed"
  sourceContainer,           \* "stopped" | "running"
  targetContainer,           \* "stopped" | "running"
  movePhase,                 \* "none" | "draining_source" | "source_stopped" | "cutover_done"
  wakeSlot,                  \* "idle" | "queued" | "spawning"
  wakeGen,                   \* 0..2 typing generation captured when detached wake queued
  typingActive,              \* BOOLEAN
  typingGen,                 \* 0..2 current typing generation
  turnCount,                 \* 0..2 bounded inbound turn counter
  dueOnSource,               \* BOOLEAN: pre-move work still due on source
  moveMsgHeld,               \* BOOLEAN: inbound message arrived while moving
  msgProcessedBySource,      \* BOOLEAN: moveMsg processed by source
  msgProcessedByTarget,      \* BOOLEAN: moveMsg processed by target
  zombieContainer,           \* BOOLEAN: safety violation flag
  clobberedTyping,           \* BOOLEAN: safety violation flag
  preStopDrainWakeSucceeded  \* BOOLEAN: reachability witness

vars == <<chatState, sourceSessionStatus, sourceContainer, targetContainer, movePhase,
          wakeSlot, wakeGen, typingActive, typingGen, turnCount, dueOnSource,
          moveMsgHeld, msgProcessedBySource, msgProcessedByTarget,
          zombieContainer, clobberedTyping, preStopDrainWakeSucceeded>>

MovePostStopSource ==
  movePhase \in {"source_stopped", "cutover_done"}

SourceForbiddenToSpawn ==
  sourceSessionStatus = "closed" \/ chatState = "declined" \/ MovePostStopSource

Init ==
  /\ chatState = "connected"
  /\ sourceSessionStatus = "active"
  /\ sourceContainer = "stopped"
  /\ targetContainer = "stopped"
  /\ movePhase = "none"
  /\ wakeSlot = "idle"
  /\ wakeGen = 0
  /\ typingActive = FALSE
  /\ typingGen = 0
  /\ turnCount = 0
  /\ dueOnSource = FALSE
  /\ moveMsgHeld = FALSE
  /\ msgProcessedBySource = FALSE
  /\ msgProcessedByTarget = FALSE
  /\ zombieContainer = FALSE
  /\ clobberedTyping = FALSE
  /\ preStopDrainWakeSucceeded = FALSE

\* --- Inbound routing (tail writes to inbound.db, starts typing, releases tail, queues detached wake) ---

RouteInboundConnected ==
  /\ chatState = "connected"
  /\ sourceSessionStatus = "active"
  /\ turnCount < 2
  /\ turnCount' = turnCount + 1
  /\ typingActive' = TRUE
  /\ typingGen' = turnCount + 1
  /\ dueOnSource' = TRUE
  /\ IF wakeSlot = "idle" THEN
       /\ wakeSlot' = "queued"
       /\ wakeGen' = turnCount + 1
     ELSE
       UNCHANGED <<wakeSlot, wakeGen>>
  /\ UNCHANGED <<chatState, sourceSessionStatus, sourceContainer, targetContainer, movePhase,
                 moveMsgHeld, msgProcessedBySource, msgProcessedByTarget,
                 zombieContainer, clobberedTyping, preStopDrainWakeSucceeded>>

RouteInboundDuringMove ==
  /\ chatState = "moving"
  /\ ~moveMsgHeld
  /\ moveMsgHeld' = TRUE
  /\ IF GuardMoveHoldBeforeCutover THEN
       \* Held message stays non-due on source until cutover copies it to target.
       UNCHANGED <<dueOnSource, wakeSlot, wakeGen>>
     ELSE
       \* Buggy unheld message during move becomes due on source as well!
       /\ dueOnSource' = TRUE
       /\ IF wakeSlot = "idle" THEN
            /\ wakeSlot' = "queued"
            /\ wakeGen' = typingGen
          ELSE
            UNCHANGED <<wakeSlot, wakeGen>>
  /\ UNCHANGED <<chatState, sourceSessionStatus, sourceContainer, targetContainer, movePhase,
                 typingActive, typingGen, turnCount, msgProcessedBySource, msgProcessedByTarget,
                 zombieContainer, clobberedTyping, preStopDrainWakeSucceeded>>

\* --- Detached wake execution (outside conversation tail, guarded by wake/close lock + veto) ---

DetachedWakeStart ==
  /\ wakeSlot = "queued"
  /\ IF GuardWakeChecksSessionAndVeto THEN
       IF SourceForbiddenToSpawn \/ ~dueOnSource THEN
         \* Vetoed or nothing due: suppress wake, stop typing only if generation still matches.
         /\ wakeSlot' = "idle"
         /\ IF GuardTypingGeneration THEN
              /\ IF typingActive /\ typingGen = wakeGen THEN typingActive' = FALSE ELSE UNCHANGED typingActive
              /\ UNCHANGED clobberedTyping
            ELSE
              /\ clobberedTyping' = IF typingActive /\ typingGen > wakeGen THEN TRUE ELSE clobberedTyping
              /\ typingActive' = FALSE
       ELSE
         /\ wakeSlot' = "spawning"
         /\ UNCHANGED <<typingActive, clobberedTyping>>
     ELSE
       \* Buggy wake skips session status & chat veto!
       /\ wakeSlot' = "spawning"
       /\ UNCHANGED <<typingActive, clobberedTyping>>
  /\ UNCHANGED <<chatState, sourceSessionStatus, sourceContainer, targetContainer, movePhase,
                 wakeGen, typingGen, turnCount, dueOnSource, moveMsgHeld,
                 msgProcessedBySource, msgProcessedByTarget, zombieContainer, preStopDrainWakeSucceeded>>

DetachedWakeFinishOk ==
  /\ wakeSlot = "spawning"
  /\ wakeSlot' = "idle"
  /\ sourceContainer' = "running"
  /\ zombieContainer' = IF SourceForbiddenToSpawn THEN TRUE ELSE zombieContainer
  /\ UNCHANGED <<chatState, sourceSessionStatus, targetContainer, movePhase,
                 wakeGen, typingActive, typingGen, turnCount, dueOnSource, moveMsgHeld,
                 msgProcessedBySource, msgProcessedByTarget, clobberedTyping, preStopDrainWakeSucceeded>>

DetachedWakeFinishFail ==
  /\ wakeSlot = "spawning"
  /\ wakeSlot' = "idle"
  /\ IF GuardTypingGeneration THEN
       /\ IF typingActive /\ typingGen = wakeGen THEN typingActive' = FALSE ELSE UNCHANGED typingActive
       /\ UNCHANGED clobberedTyping
     ELSE
       /\ clobberedTyping' = IF typingActive /\ typingGen > wakeGen THEN TRUE ELSE clobberedTyping
       /\ typingActive' = FALSE
  /\ UNCHANGED <<chatState, sourceSessionStatus, sourceContainer, targetContainer, movePhase,
                 wakeGen, typingGen, turnCount, dueOnSource, moveMsgHeld,
                 msgProcessedBySource, msgProcessedByTarget, zombieContainer, preStopDrainWakeSucceeded>>

\* --- Source container drains due messages ---

SourceProcessDue ==
  /\ sourceContainer = "running"
  /\ dueOnSource = TRUE
  /\ dueOnSource' = FALSE
  /\ typingActive' = FALSE
  /\ msgProcessedBySource' =
       IF moveMsgHeld /\ ~GuardMoveHoldBeforeCutover THEN TRUE ELSE msgProcessedBySource
  /\ UNCHANGED <<chatState, sourceSessionStatus, sourceContainer, targetContainer, movePhase,
                 wakeSlot, wakeGen, typingGen, turnCount, moveMsgHeld,
                 msgProcessedByTarget, zombieContainer, clobberedTyping, preStopDrainWakeSucceeded>>

\* --- closeChat (declined / detached) ---

CloseChat ==
  /\ chatState \in {"connected", "moving"}
  /\ IF GuardStopAwaitsInflightWake THEN wakeSlot # "spawning" ELSE TRUE
  /\ chatState' = "declined"
  /\ sourceSessionStatus' = "closed"
  /\ sourceContainer' = "stopped"
  /\ dueOnSource' = FALSE
  /\ typingActive' = FALSE
  /\ UNCHANGED <<targetContainer, movePhase, wakeSlot, wakeGen, typingGen, turnCount,
                 moveMsgHeld, msgProcessedBySource, msgProcessedByTarget,
                 zombieContainer, clobberedTyping, preStopDrainWakeSucceeded>>

\* --- moveChat lifecycle: admit -> pre-stop drain wake -> stopSource -> finishMove ---

MoveChatAdmit ==
  /\ chatState = "connected"
  /\ movePhase = "none"
  /\ chatState' = "moving"
  /\ movePhase' = "draining_source"
  /\ UNCHANGED <<sourceSessionStatus, sourceContainer, targetContainer,
                 wakeSlot, wakeGen, typingActive, typingGen, turnCount, dueOnSource,
                 moveMsgHeld, msgProcessedBySource, msgProcessedByTarget,
                 zombieContainer, clobberedTyping, preStopDrainWakeSucceeded>>

MoveChatPreStopDrainWake ==
  /\ chatState = "moving"
  /\ movePhase = "draining_source"
  /\ sourceSessionStatus = "active"
  /\ dueOnSource = TRUE
  /\ sourceContainer = "stopped"
  /\ wakeSlot = "idle"
  \* Allowed by wake veto because movePhase = "draining_source" (~MovePostStopSource)!
  /\ sourceContainer' = "running"
  /\ preStopDrainWakeSucceeded' = TRUE
  /\ UNCHANGED <<chatState, sourceSessionStatus, targetContainer, movePhase,
                 wakeSlot, wakeGen, typingActive, typingGen, turnCount, dueOnSource,
                 moveMsgHeld, msgProcessedBySource, msgProcessedByTarget,
                 zombieContainer, clobberedTyping>>

MoveChatStopSource ==
  /\ chatState = "moving"
  /\ movePhase = "draining_source"
  /\ ~dueOnSource
  /\ IF GuardStopAwaitsInflightWake THEN wakeSlot # "spawning" ELSE TRUE
  /\ movePhase' = "source_stopped"
  /\ sourceContainer' = "stopped"
  /\ typingActive' = FALSE
  /\ UNCHANGED <<chatState, sourceSessionStatus, targetContainer, wakeSlot, wakeGen,
                 typingGen, turnCount, dueOnSource, moveMsgHeld,
                 msgProcessedBySource, msgProcessedByTarget, zombieContainer,
                 clobberedTyping, preStopDrainWakeSucceeded>>

MoveChatFinishCutover ==
  /\ chatState = "moving"
  /\ movePhase = "source_stopped"
  /\ sourceContainer = "stopped"
  /\ IF GuardStopAwaitsInflightWake THEN wakeSlot # "spawning" ELSE TRUE
  /\ chatState' = "job"
  /\ movePhase' = "cutover_done"
  /\ sourceSessionStatus' = "closed"
  /\ targetContainer' = IF moveMsgHeld THEN "running" ELSE targetContainer
  /\ msgProcessedByTarget' = IF moveMsgHeld THEN TRUE ELSE msgProcessedByTarget
  /\ UNCHANGED <<sourceContainer, wakeSlot, wakeGen, typingActive, typingGen, turnCount,
                 dueOnSource, moveMsgHeld, msgProcessedBySource, zombieContainer,
                 clobberedTyping, preStopDrainWakeSucceeded>>

IdleTerminal ==
  /\ (chatState = "declined" \/ movePhase = "cutover_done")
  /\ wakeSlot = "idle"
  /\ UNCHANGED vars

Next ==
  \/ RouteInboundConnected
  \/ RouteInboundDuringMove
  \/ DetachedWakeStart
  \/ DetachedWakeFinishOk
  \/ DetachedWakeFinishFail
  \/ SourceProcessDue
  \/ CloseChat
  \/ MoveChatAdmit
  \/ MoveChatPreStopDrainWake
  \/ MoveChatStopSource
  \/ MoveChatFinishCutover
  \/ IdleTerminal

Spec == Init /\ [][Next]_vars

\* --- Safety Invariants ---

NoZombieContainerOnClosedOrPostStopSourceSession ==
  ~zombieContainer /\ ~(sourceContainer = "running" /\ SourceForbiddenToSpawn)

NoDuplicateProcessingAcrossMoveCutover ==
  ~(msgProcessedBySource /\ msgProcessedByTarget)

NoZombieOrClobberedTypingIndicator ==
  ~clobberedTyping

\* --- Reachability Witnesses (negated invariants for reach_*.cfg) ---

NeverReachPreStopDrainWake ==
  ~preStopDrainWakeSucceeded

NeverReachMoveCutoverDone ==
  ~(movePhase = "cutover_done" /\ targetContainer = "running" /\ msgProcessedByTarget)

NeverReachDeclinedClean ==
  ~(chatState = "declined" /\ sourceSessionStatus = "closed" /\ sourceContainer = "stopped" /\ wakeSlot = "idle" /\ ~typingActive)

NeverReachStaleWakePreservesNewerTyping ==
  ~(turnCount = 2 /\ wakeSlot = "idle" /\ typingActive /\ typingGen = 2 /\ sourceContainer = "stopped")

====
