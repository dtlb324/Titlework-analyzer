# AGENTS.md

## Project: Mineral Ownership Builder (`title-analyzer`)

AI title-chain research tool for landmen. Node 26 ESM, zero web framework
(`node:http` in `server.js`). The page heading is Mineral Ownership Builder,
the document `<title>` is Mineral Title Analyzer, and `README.md` calls the
product Titlework Analyzer. Full setup (Neon, API keys, GCS, Cloud Run) lives
in `README.md` — follow it; this file is a pointer, not a copy.

- Services: `server.js` (API + static `public/index.html`, default port 8080)
  and `worker.js` (queue loop). The worker health server stays up when the
  loop is off and exposes `GET /healthz` and `POST /internal/drain`.
  Drain requires `INTERNAL_DRAIN_TOKEN` via `X-Internal-Drain-Token`
  (`secureCompare`). Production (`NODE_ENV=production` or Cloud Run
  `K_SERVICE`) fails closed when the token is unset. The production caller
  is Cloud Scheduler; it must send the header (see
  `docs/worker-synthesis-scheduler-runbook.md`).
- Data: Neon Postgres. `api/_lib/jobs.js` validates (via `api/_lib/validators.js`),
  stores, and runs `createSchemaEnsurer` (`api/_lib/schema.js`), which uses a
  1-query `schema_meta` fast path (`CURRENT_SCHEMA_VERSION`) and an advisory
  lock for `CREATE TABLE IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS` DDL.
  No migration files — bump `CURRENT_SCHEMA_VERSION` whenever DDL changes.
  GCS signed URLs live in `api/_lib/storage.js`; the browser uploads straight to
  the bucket.
- AI: `gemini-helium` (low effort) abstracts each chunk (`api/_lib/abstraction.js`)
  and writes partial synthesis on large jobs. `claude-sonnet-5-6` writes the
  final opinion, answers follow-ups, and re-reads low-confidence abstracts
  (`api/_lib/synthesis.js`, `ABSTRACT_ESCALATION_MODEL`).
  `MODEL_PROVIDER=openrouter` sends calls through OpenRouter
  (`shouldUseOpenRouter` in `api/_lib/openrouter-request.js`, used by
  `api/_lib/model-client.js`). A model id that already contains `/` takes
  that route too. `claude-sonnet-5-6` maps to OpenRouter `anthropic/claude-sonnet-5.6`.
- Frontend is split into `public/index.html`, `public/app.css`, and `public/app.js`.

### Commands

- `npm install`, then `npm test`. The `test` script runs
  `scripts/run-tests.mjs`, which auto-discovers `test/*.test.js` and runs them
  in parallel (supports `npm test -- <filter>`, `--concurrency=N` / `-j N`,
  `TEST_CONCURRENCY`, `--verbose`, and `--list`). Each file is a small script
  with its own `assert` / `test()` helper.
- Outside `*.test.js`: `test/smoke-server.js` is a manual server on port 3456.
- CI (`.github/workflows/test.yml`, pull requests and pushes to `Main` and `main`) runs
  `npm ci`, `npm test`, and `docker build` on Node 26. There is no lint script.
- Local dev loads git-ignored `.env.local`: `npm run dev`, plus
  `npm run dev:worker` in a second terminal. Open `http://localhost:8080`.
  With no `.env.local`, `npm run dev` exits before listen (`node --env-file`
  requires the file).
- `npm start` / `npm run start:worker` read the process environment (the
  container command). Use them when the variables are already set.

### Do not break

- Chunk claims are one conditional `UPDATE ... RETURNING`
  (`claimChunkForAbstraction`). The `WHERE` admits `pending`, a due
  `retry_wait`, an expired lease, or the same worker's current lease.
- Abstract persistence saves only while that worker still holds the
  processing lease (`saveDocumentAbstract`). A lost race returns null and
  the caller reports `stale`.
- Changing an existing abstract's text deletes cached `job_results` and
  clears the synthesis plan and preview inside `saveDocumentAbstract`,
  unless `preserveSynthesisPlan` is set.
- `processSynthesisJob` re-reads the job and skips the final merge when
  status is `canceled`, on both the all-segments-complete path and the
  degraded failed-segment path (fixed 2026-09). A late cancel must not
  start a billable Sonnet merge.
- `saveJobResult` advances the job status only if it still equals the
  status it read (`AND status = ...`), so a concurrent completion or cancel
  is never overwritten. Its merge-lease release runs in `finally`, guarded
  by the merge worker id.
- Final-merge preview writes and writer-owned clears (`setSynthesisPreview`,
  `clearSynthesisPreview`) match the active `synthesis_plan_id` and merge
  worker id when `mergeWorkerId` is passed. Both merge paths in
  `processSynthesisJob` pass `planId` and `mergeWorkerId`, so a stale writer
  cannot leave a complete preview that `tryRecoverMergePreview` reuses.
- Queue status catches swallow only `isInvalidJobStatusTransition` errors;
  storage failures propagate.
- Status transitions go through `VALID_TRANSITIONS` and `TERMINAL_STATUSES`
  in `api/_lib/jobs.js`. Update both when adding a state.
- Re-saving the same `planId` in `saveSynthesisPlan` is safe in production:
  the segment `ON CONFLICT DO UPDATE` writes bounds, document ids, filenames,
  and estimated bytes. `createMemoryPhase5Store` in `test/synthesis.test.js`
  is a Map mock, not that SQL.
- Claude request bodies are `model`, `max_tokens`, `system`, and `messages`
  (`buildMessagesRequestBody` in `api/_lib/anthropic-request.js`). Sonnet 5
  and Sonnet 5.6 reject thinking budgets, `temperature`, `top_p`, and `top_k`.
  Sonnet 5.6 cannot turn thinking off. Both request builders send it at `medium`
  effort (`defaultClaudeEffort`). The OCR lab can pass its own effort (Haiku 5.5
  runs at `medium`).

### Safety

- A job id (`job_` + UUID) plus one shared `APP_PASSWORD` is the access
  check. There is no per-user ACL; leave that design in place.
  `docs/phase-2-durable-storage.md` still describes session-scoped rows and
  Vercel Blob. The code is the contract.
- `requireJobPassword` (`api/_lib/jobs.js`) allows the request when
  `APP_PASSWORD` is unset outside production. Production
  (`NODE_ENV=production` or Cloud Run `K_SERVICE`) returns 401 until
  `APP_PASSWORD` is set. `requireServerAbstractionPassword`
  (`api/jobs/[...path].js`) is the extra gate on abstraction and synthesis
  start/status/process/preview, retry, follow-up, and the abstract list. It
  checks `x-app-password` with `secureCompare` and returns 401 when
  `APP_PASSWORD` is unset.
- The rate-limit IP is the rightmost `X-Forwarded-For` hop (`getClientIp`
  in `api/_lib/client-ip.js`) only with nonblank Cloud Run `K_SERVICE`.
  Other deployments ignore forwarded headers and use the socket address.
- `POST /internal/drain` (`worker.js`) verifies `x-internal-drain-token`
  against `INTERNAL_DRAIN_TOKEN` via `secureCompare`. Production fails closed
  when that token is unset. Set it on the worker before a release that
  includes the check, and send the same value from Cloud Scheduler.
  `/healthz` stays unauthenticated. The worker is still deployed
  `--no-allow-unauthenticated`; Cloud Run IAM is the outer gate.
- Ignored local state: `.env*` (except placeholder `.env.example`),
  `.tmp-gcloud/`, `scripts/ocr-comparison-results/`, and
  `scripts/sample-docs/`.
- The final merge and escalation re-reads are billable Sonnet calls. Do not
  add a retry or fallback that fires them again on its own.

### Release

Bump `package.json` and both root version fields in `package-lock.json`
(top-level `"version"` and `packages[""].version`). Add
`docs/releases/vX.Y.Z.md`. Push `main`, then push a lowercase `vX.Y.Z` tag
that matches `package.json`. Follow README "Cut a release".

`.github/workflows/release.yml` validates the tag, runs the tests, and
creates the GitHub Release. Only when the repository variable
`DEPLOY_TO_CLOUD_RUN` is `true` does it also deploy the worker and then the
API from the same image digest without traffic, run `scripts/verify-release.mjs`
against the `candidate` revision, and move traffic only when it passes; a failed
deploy blocks the release. A normal release does not use `gcloud run deploy`.
Leave Cloud Build and Cloud Run source-deploy triggers off `main`.

`node test/release.test.js` checks tag shape, the release workflow, and
exact phrases in `README.md` and `SECURITY.md`. Run it before editing those
files. Lockfile versions and `docs/releases/` are manual; that test does not
read them.

### Production vs local

- Production sets `WORKER_DISABLED=true` (loop off, `--min-instances 0`) on
  the worker and `WORKFLOW_KICK_ON_START=false` on the API service.
  The release workflow does not create a Cloud Scheduler job. An open
  browser tab drives work: `/abstraction/process` and `/synthesis/process`
  process batches while the browser polls (or `kickWorkflowOnStart` kicks a
  bounded batch when enabled). Optional scheduler setup
  is `docs/worker-synthesis-scheduler-runbook.md`. The worker service needs
  `INTERNAL_DRAIN_TOKEN` before that scheduler can call `POST /internal/drain`.
- Elsewhere, run `npm run dev:worker`, or leave the tab open so the same
  API kick processes the job.

## Cursor Cloud specific instructions

`npm test` needs no API keys, database, or `.env.local`. `npm run dev`
needs that file or it exits before listen.

Behavioral guidelines to reduce common LLM coding mistakes. Merge with project-specific instructions as needed.

**Tradeoff:** These guidelines bias toward caution over speed. For trivial tasks, use judgment.

## 1. Think Before Coding

**Don't assume. Don't hide confusion. Surface tradeoffs.**

Before implementing:
- State your assumptions explicitly. If uncertain, ask.
- If multiple interpretations exist, present them - don't pick silently.
- If a simpler approach exists, say so. Push back when warranted.
- If something is unclear, stop. Name what's confusing. Ask.

## 2. Simplicity First

**Minimum code that solves the problem. Nothing speculative.**

- No features beyond what was asked.
- No abstractions for single-use code.
- No "flexibility" or "configurability" that wasn't requested.
- No error handling for impossible scenarios.
- If you write 200 lines and it could be 50, rewrite it.

Ask yourself: "Would a senior engineer say this is overcomplicated?" If yes, simplify.

## 3. Surgical Changes

**Touch only what you must. Clean up only your own mess.**

When editing existing code:
- Don't "improve" adjacent code, comments, or formatting.
- Don't refactor things that aren't broken.
- Match existing style, even if you'd do it differently.
- If you notice unrelated dead code, mention it - don't delete it.

When your changes create orphans:
- Remove imports/variables/functions that YOUR changes made unused.
- Don't remove pre-existing dead code unless asked.

The test: Every changed line should trace directly to the user's request.

## 4. Goal-Driven Execution

**Define success criteria. Loop until verified.**

Transform tasks into verifiable goals:
- "Add validation" → "Write tests for invalid inputs, then make them pass"
- "Fix the bug" → "Write a test that reproduces it, then make it pass"
- "Refactor X" → "Ensure tests pass before and after"

For multi-step tasks, state a brief plan:
```
1. [Step] → verify: [check]
2. [Step] → verify: [check]
3. [Step] → verify: [check]
```

Strong success criteria let you loop independently. Weak criteria ("make it work") require constant clarification.

**These guidelines are working if:** fewer unnecessary changes in diffs, fewer rewrites due to overcomplication, and clarifying questions come before implementation rather than after mistakes.
