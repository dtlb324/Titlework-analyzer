---------------------------- MODULE SynthesisMergeCancel ----------------------------

EXTENDS Integers, FiniteSets

CONSTANTS Workers
ASSUME Workers /= {}

VARIABLES
  status,
  mergeOwner,
  mergeStarted,
  pc,
  hasResult,
  billed,
  gateSawLive,
  readStatus,
  everCanceled

None == "none"

StatusSynthesizing == "synthesizing"
StatusCanceled == "canceled"
StatusComplete == "complete"
StatusFailed == "failed"
StatusPartialFailed == "partial_failed"

TypeOK ==
  /\ status \in {
       StatusSynthesizing,
       StatusCanceled,
       StatusComplete,
       StatusFailed,
       StatusPartialFailed
     }
  /\ mergeOwner \in {None} \cup Workers
  /\ mergeStarted \in BOOLEAN
  /\ pc \in [Workers -> {
       "idle",
       "gate_ok",
       "claimed",
       "billed",
       "inserting",
       "done"
     }]
  /\ hasResult \in BOOLEAN
  /\ billed \subseteq Workers
  /\ gateSawLive \subseteq Workers
  /\ readStatus \in [Workers -> {
       StatusSynthesizing,
       StatusCanceled,
       StatusComplete,
       StatusFailed,
       StatusPartialFailed,
       None
     }]
  /\ everCanceled \in BOOLEAN

Init ==
  /\ status = StatusSynthesizing
  /\ mergeOwner = None
  /\ mergeStarted = FALSE
  /\ pc = [w \in Workers |-> "idle"]
  /\ hasResult = FALSE
  /\ billed = {}
  /\ gateSawLive = {}
  /\ readStatus = [w \in Workers |-> None]
  /\ everCanceled = FALSE

UserCancel ==
  /\ status \notin {StatusCanceled, StatusComplete}
  /\ status' = StatusCanceled
  /\ mergeOwner' = None
  /\ everCanceled' = TRUE
  /\ UNCHANGED <<mergeStarted, pc, hasResult, billed, gateSawLive, readStatus>>

GateCheck(w) ==
  /\ pc[w] = "idle"
  /\ status /= StatusCanceled
  /\ ~hasResult
  /\ pc' = [pc EXCEPT ![w] = "gate_ok"]
  /\ gateSawLive' = gateSawLive \cup {w}
  /\ UNCHANGED <<status, mergeOwner, mergeStarted, hasResult, billed, readStatus, everCanceled>>

ClaimMerge(w) ==
  /\ pc[w] = "gate_ok"
  /\ status = StatusSynthesizing
  /\ mergeOwner = None
  /\ ~hasResult
  /\ mergeOwner' = w
  /\ pc' = [pc EXCEPT ![w] = "claimed"]
  /\ UNCHANGED <<status, mergeStarted, hasResult, billed, gateSawLive, readStatus, everCanceled>>

BillableMerge(w) ==
  /\ pc[w] = "claimed"
  /\ w \in gateSawLive
  /\ status = StatusSynthesizing
  /\ mergeOwner = w
  /\ ~mergeStarted
  /\ mergeStarted' = TRUE
  /\ pc' = [pc EXCEPT ![w] = "billed"]
  /\ billed' = billed \cup {w}
  /\ UNCHANGED <<status, mergeOwner, hasResult, gateSawLive, readStatus, everCanceled>>

SaveRead(w) ==
  /\ pc[w] = "billed"
  /\ IF status = StatusCanceled
     THEN /\ pc' = [pc EXCEPT ![w] = "done"]
          /\ mergeOwner' = IF mergeOwner = w THEN None ELSE mergeOwner
          /\ UNCHANGED <<status, mergeStarted, hasResult, billed, gateSawLive, readStatus, everCanceled>>
     ELSE /\ readStatus' = [readStatus EXCEPT ![w] = status]
          /\ pc' = [pc EXCEPT ![w] = "inserting"]
          /\ UNCHANGED <<status, mergeOwner, mergeStarted, hasResult, billed, gateSawLive, everCanceled>>

SaveCommit(w) ==
  /\ pc[w] = "inserting"
  /\ IF status = readStatus[w] /\ mergeOwner = w
     THEN /\ status' = StatusComplete
          /\ hasResult' = TRUE
          /\ mergeOwner' = None
          /\ pc' = [pc EXCEPT ![w] = "done"]
          /\ UNCHANGED <<mergeStarted, billed, gateSawLive, readStatus, everCanceled>>
     ELSE /\ mergeOwner' = IF mergeOwner = w THEN None ELSE mergeOwner
          /\ pc' = [pc EXCEPT ![w] = "done"]
          /\ UNCHANGED <<status, mergeStarted, hasResult, billed, gateSawLive, readStatus, everCanceled>>

Done(w) ==
  /\ pc[w] = "done"
  /\ UNCHANGED <<status, mergeOwner, mergeStarted, pc, hasResult, billed, gateSawLive, readStatus, everCanceled>>

JobSettled ==
  /\ status \in {StatusCanceled, StatusComplete}
  /\ \A w \in Workers : pc[w] \in {"idle", "done"}
  /\ UNCHANGED <<status, mergeOwner, mergeStarted, pc, hasResult, billed, gateSawLive, readStatus, everCanceled>>

WorkerNext(w) ==
  \/ GateCheck(w)
  \/ ClaimMerge(w)
  \/ BillableMerge(w)
  \/ SaveRead(w)
  \/ SaveCommit(w)
  \/ Done(w)

Next ==
  \/ UserCancel
  \/ \E w \in Workers : WorkerNext(w)
  \/ JobSettled

vars == <<status, mergeOwner, mergeStarted, pc, hasResult, billed, gateSawLive, readStatus, everCanceled>>

Spec == Init /\ [][Next]_vars

CanceledNeverLeaves ==
  everCanceled => status = StatusCanceled

NoResultWhileCanceled ==
  status = StatusCanceled => ~hasResult

SingleBillableMerge ==
  Cardinality(billed) <= 1

BillOnlyAfterLiveGate ==
  billed \subseteq gateSawLive

=============================================================================
