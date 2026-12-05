---------------------------- MODULE SynthesisMergeCancel ----------------------------
\* Model of the final-merge / cancel race in processSynthesisJob.
\* Code anchors:
\*   api/_lib/synthesis.js  processSynthesisJob (mergeCanceled gate, claimFinalWriter, runOrRecoverMerge)
\*   api/_lib/jobs.js       claimSynthesisMerge, saveJobResult, cancelJob
\*
\* Scope: one synthesizing job, all segments already complete, one or two merge workers,
\* and a user cancel. Segment work, plan changes, and preview recovery are out of scope.
\* saveJobResult is a getJob read, then one statement: the guarded status CAS (status and merge lease) and
\* the job_results insert commit together, so the commit is one atomic step here.

EXTENDS Integers, FiniteSets

CONSTANTS Workers
\* Workers is a non-empty set of merge worker ids, e.g. {w1, w2}.

VARIABLES
  status,       \* analysis_jobs.status
  mergeOwner,   \* synthesis_merge_worker_id, or None
  pc,           \* per-worker program counter in the merge path
  hasResult,    \* job_results row present for this plan
  billed,       \* workers that entered the billable Sonnet merge
  gateSawLive,  \* workers that passed the mergeCanceled gate while status /= canceled
  readStatus,   \* status each worker observed at saveJobResult getJob (for CAS)
  everCanceled  \* history: the job has been canceled at some point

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
  /\ pc = [w \in Workers |-> "idle"]
  /\ hasResult = FALSE
  /\ billed = {}
  /\ gateSawLive = {}
  /\ readStatus = [w \in Workers |-> None]
  /\ everCanceled = FALSE

\* cancelJob: status <- canceled, clear merge lease. Complete is not canceled.
UserCancel ==
  /\ status \notin {StatusCanceled, StatusComplete}
  /\ status' = StatusCanceled
  /\ mergeOwner' = None
  /\ everCanceled' = TRUE
  /\ UNCHANGED <<pc, hasResult, billed, gateSawLive, readStatus>>

\* mergeGateJob / mergeCanceled before either merge branch.
GateCheck(w) ==
  /\ pc[w] = "idle"
  /\ status /= StatusCanceled
  /\ ~hasResult
  /\ pc' = [pc EXCEPT ![w] = "gate_ok"]
  /\ gateSawLive' = gateSawLive \cup {w}
  /\ UNCHANGED <<status, mergeOwner, hasResult, billed, readStatus, everCanceled>>

\* claimSynthesisMerge: status <> canceled and lease free.
ClaimMerge(w) ==
  /\ pc[w] = "gate_ok"
  /\ status /= StatusCanceled
  /\ mergeOwner = None
  /\ ~hasResult
  /\ mergeOwner' = w
  /\ pc' = [pc EXCEPT ![w] = "claimed"]
  /\ UNCHANGED <<status, hasResult, billed, gateSawLive, readStatus, everCanceled>>

\* runOrRecoverMerge. Live code does not re-read status; cancel may have cleared the lease.
BillableMerge(w) ==
  /\ pc[w] = "claimed"
  /\ w \in gateSawLive
  /\ pc' = [pc EXCEPT ![w] = "billed"]
  /\ billed' = billed \cup {w}
  /\ UNCHANGED <<status, mergeOwner, hasResult, gateSawLive, readStatus, everCanceled>>

\* saveJobResult: getJob. Canceled => return null (modeled as abort).
SaveRead(w) ==
  /\ pc[w] = "billed"
  /\ IF status = StatusCanceled
     THEN /\ pc' = [pc EXCEPT ![w] = "done"]
          /\ mergeOwner' = IF mergeOwner = w THEN None ELSE mergeOwner
          /\ UNCHANGED <<status, hasResult, billed, gateSawLive, readStatus, everCanceled>>
     ELSE /\ readStatus' = [readStatus EXCEPT ![w] = status]
          /\ pc' = [pc EXCEPT ![w] = "inserting"]
          /\ UNCHANGED <<status, mergeOwner, hasResult, billed, gateSawLive, everCanceled>>

\* One statement: UPDATE analysis_jobs ... WHERE status = readStatus[w] AND the merge lease is this worker's,
\* and INSERT INTO job_results ... FROM that update. Both commit or neither does. finally releases the lease.
SaveCommit(w) ==
  /\ pc[w] = "inserting"
  /\ IF status = readStatus[w] /\ mergeOwner = w
     THEN /\ status' = StatusComplete
          /\ hasResult' = TRUE
          /\ mergeOwner' = None
          /\ pc' = [pc EXCEPT ![w] = "done"]
          /\ UNCHANGED <<billed, gateSawLive, readStatus, everCanceled>>
     ELSE /\ mergeOwner' = IF mergeOwner = w THEN None ELSE mergeOwner
          /\ pc' = [pc EXCEPT ![w] = "done"]
          /\ UNCHANGED <<status, hasResult, billed, gateSawLive, readStatus, everCanceled>>

Done(w) ==
  /\ pc[w] = "done"
  /\ UNCHANGED <<status, mergeOwner, pc, hasResult, billed, gateSawLive, readStatus, everCanceled>>

JobSettled ==
  /\ status \in {StatusCanceled, StatusComplete}
  /\ \A w \in Workers : pc[w] \in {"idle", "done"}
  /\ UNCHANGED <<status, mergeOwner, pc, hasResult, billed, gateSawLive, readStatus, everCanceled>>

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

vars == <<status, mergeOwner, pc, hasResult, billed, gateSawLive, readStatus, everCanceled>>

Spec == Init /\ [][Next]_vars

\* A canceled job never flips to complete via the CAS (sticky terminal). everCanceled makes this a state
\* invariant; status = canceled => status = canceled would hold in every state and catch nothing.
CanceledNeverLeaves ==
  everCanceled => status = StatusCanceled

\* No result row while canceled, for the modeled path only: a merge whose save moves the job to complete.
\* Holds since saveJobResult became one statement (the insert happens only when the status CAS matched, and
\* cancel cannot follow a complete job). Not modeled: a partial_failed or failed save, which cancel may follow
\* (VALID_TRANSITIONS allows it) and which keeps its job_results row, so the real store can be canceled with a result.
NoResultWhileCanceled ==
  status = StatusCanceled => ~hasResult

\* At most one worker ever starts the billable Sonnet merge. (mergeOwner is a single value, so "one lease
\* owner" is already TypeOK; the cost promise is about billing.)
SingleBillableMerge ==
  Cardinality(billed) <= 1

\* Billable merge only for workers that passed the live-job gate.
BillOnlyAfterLiveGate ==
  billed \subseteq gateSawLive

\* Stronger cost promise (not closed by the gate alone). Expected FAIL when cancel
\* lands after ClaimMerge and before BillableMerge. Enable in the cfg to hunt it.
\* ResidualNoBillWhileCanceled == status = StatusCanceled => billed = {}

=============================================================================
