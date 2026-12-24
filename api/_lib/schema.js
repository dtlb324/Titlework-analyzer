export const CURRENT_SCHEMA_VERSION = 5;

export const SCHEMA_ADVISORY_LOCK_ID = 741852963;
const SCHEMA_ALREADY_CURRENT_CODE = 'TA001';

function literalQuery(q, text) {
  return q(Object.assign([text], { raw: [text] }));
}

export function createRateLimitsTable(q) {
  return q`
      CREATE TABLE IF NOT EXISTS rate_limits (
        scope text NOT NULL,
        ip_hash text NOT NULL,
        count integer NOT NULL DEFAULT 0,
        failed_auth integer NOT NULL DEFAULT 0,
        window_start bigint NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (scope, ip_hash)
      )
    `;
}

function isMissingSchemaMetaError(err) {
  const code = String(err?.code || '');
  const message = String(err?.message || '');
  return code === '42P01' || /relation\s+"?schema_meta"?\s+does not exist/i.test(message);
}

function buildDdlQueries(q) {
  return [
    q`
      CREATE TABLE IF NOT EXISTS schema_meta (
        key text PRIMARY KEY,
        version integer NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `,
    q`
      CREATE TABLE IF NOT EXISTS analysis_jobs (
        id text PRIMARY KEY,
        status text NOT NULL,
        subject_tract text,
        context_notes text,
        total_documents integer NOT NULL CHECK (total_documents >= 0),
        total_chunks integer NOT NULL DEFAULT 0 CHECK (total_chunks >= 0),
        completed_documents integer NOT NULL DEFAULT 0 CHECK (completed_documents >= 0),
        failed_documents integer NOT NULL DEFAULT 0 CHECK (failed_documents >= 0),
        completed_chunks integer NOT NULL DEFAULT 0 CHECK (completed_chunks >= 0),
        failed_chunks integer NOT NULL DEFAULT 0 CHECK (failed_chunks >= 0),
        current_phase text NOT NULL,
        error_message text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        started_at timestamptz,
        completed_at timestamptz
      )
    `,
    q`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS job_name text`,
    q`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS uploads_finalized_at timestamptz`,
    q`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS total_chunks integer NOT NULL DEFAULT 0 CHECK (total_chunks >= 0)`,
    q`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS completed_chunks integer NOT NULL DEFAULT 0 CHECK (completed_chunks >= 0)`,
    q`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS failed_chunks integer NOT NULL DEFAULT 0 CHECK (failed_chunks >= 0)`,
    q`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS abstract_chunk_total integer NOT NULL DEFAULT 0 CHECK (abstract_chunk_total >= 0)`,
    q`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS abstract_chunk_completed integer NOT NULL DEFAULT 0 CHECK (abstract_chunk_completed >= 0)`,
    q`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS abstract_chunk_failed integer NOT NULL DEFAULT 0 CHECK (abstract_chunk_failed >= 0)`,
    q`
      CREATE TABLE IF NOT EXISTS job_documents (
        id text PRIMARY KEY,
        job_id text NOT NULL REFERENCES analysis_jobs(id) ON DELETE CASCADE,
        original_filename text NOT NULL,
        media_type text NOT NULL,
        size_bytes integer NOT NULL CHECK (size_bytes >= 0),
        page_start integer,
        page_end integer,
        split_from text,
        fingerprint text,
        checksum_sha256 text,
        upload_status text NOT NULL DEFAULT 'pending',
        chunk_count integer NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
        completed_chunk_count integer NOT NULL DEFAULT 0 CHECK (completed_chunk_count >= 0),
        failed_chunk_count integer NOT NULL DEFAULT 0 CHECK (failed_chunk_count >= 0),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `,
    q`ALTER TABLE job_documents ADD COLUMN IF NOT EXISTS original_filename text`,
    q`ALTER TABLE job_documents ADD COLUMN IF NOT EXISTS job_id text`,
    q`ALTER TABLE job_documents ADD COLUMN IF NOT EXISTS media_type text`,
    q`ALTER TABLE job_documents ADD COLUMN IF NOT EXISTS size_bytes integer CHECK (size_bytes IS NULL OR size_bytes >= 0)`,
    q`ALTER TABLE job_documents ADD COLUMN IF NOT EXISTS page_start integer`,
    q`ALTER TABLE job_documents ADD COLUMN IF NOT EXISTS page_end integer`,
    q`ALTER TABLE job_documents ADD COLUMN IF NOT EXISTS split_from text`,
    q`ALTER TABLE job_documents ADD COLUMN IF NOT EXISTS fingerprint text`,
    q`ALTER TABLE job_documents ADD COLUMN IF NOT EXISTS checksum_sha256 text`,
    q`ALTER TABLE job_documents ADD COLUMN IF NOT EXISTS upload_status text NOT NULL DEFAULT 'pending'`,
    q`ALTER TABLE job_documents ADD COLUMN IF NOT EXISTS chunk_count integer NOT NULL DEFAULT 0 CHECK (chunk_count >= 0)`,
    q`ALTER TABLE job_documents ADD COLUMN IF NOT EXISTS completed_chunk_count integer NOT NULL DEFAULT 0 CHECK (completed_chunk_count >= 0)`,
    q`ALTER TABLE job_documents ADD COLUMN IF NOT EXISTS failed_chunk_count integer NOT NULL DEFAULT 0 CHECK (failed_chunk_count >= 0)`,
    q`ALTER TABLE job_documents ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()`,
    q`ALTER TABLE job_documents ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now()`,
    q`
      CREATE TABLE IF NOT EXISTS document_chunks (
        id text PRIMARY KEY,
        job_id text NOT NULL REFERENCES analysis_jobs(id) ON DELETE CASCADE,
        document_id text NOT NULL REFERENCES job_documents(id) ON DELETE CASCADE,
        chunk_order integer NOT NULL CHECK (chunk_order >= 0),
        original_filename text NOT NULL,
        blob_key text NOT NULL,
        blob_url text,
        media_type text NOT NULL,
        size_bytes integer NOT NULL CHECK (size_bytes >= 0),
        page_start integer,
        page_end integer,
        split_from text,
        fingerprint text NOT NULL,
        checksum_sha256 text,
        upload_status text NOT NULL DEFAULT 'pending',
        upload_attempts integer NOT NULL DEFAULT 0 CHECK (upload_attempts >= 0),
        last_error_message text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        completed_at timestamptz
      )
    `,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS chunk_order integer CHECK (chunk_order IS NULL OR chunk_order >= 0)`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS job_id text`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS document_id text`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS original_filename text`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS blob_key text`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS blob_url text`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS media_type text`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS size_bytes integer CHECK (size_bytes IS NULL OR size_bytes >= 0)`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS page_start integer`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS page_end integer`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS split_from text`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS fingerprint text`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS checksum_sha256 text`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS upload_status text NOT NULL DEFAULT 'pending'`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS upload_attempts integer NOT NULL DEFAULT 0 CHECK (upload_attempts >= 0)`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS last_error_message text`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now()`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS completed_at timestamptz`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS abstraction_status text NOT NULL DEFAULT 'pending'`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS abstraction_attempts integer NOT NULL DEFAULT 0 CHECK (abstraction_attempts >= 0)`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS abstraction_reclaims integer NOT NULL DEFAULT 0 CHECK (abstraction_reclaims >= 0)`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS abstraction_error_type text`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS abstraction_error_message text`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS payload_bytes integer CHECK (payload_bytes IS NULL OR payload_bytes >= 0)`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS latency_ms integer CHECK (latency_ms IS NULL OR latency_ms >= 0)`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS model_used text`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS input_tokens integer CHECK (input_tokens IS NULL OR input_tokens >= 0)`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS output_tokens integer CHECK (output_tokens IS NULL OR output_tokens >= 0)`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS abstraction_completed_at timestamptz`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS split_parent_chunk_id text`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS split_reason text`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS abstraction_claimed_at timestamptz`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS abstraction_lease_expires_at timestamptz`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS abstraction_worker_id text`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS abstraction_retry_at timestamptz`,
    q`ALTER TABLE document_chunks ADD COLUMN IF NOT EXISTS abstraction_escalation_started boolean NOT NULL DEFAULT false`,
    q`
      CREATE TABLE IF NOT EXISTS document_abstracts (
        id text PRIMARY KEY,
        job_id text NOT NULL REFERENCES analysis_jobs(id) ON DELETE CASCADE,
        document_id text NOT NULL REFERENCES job_documents(id) ON DELETE CASCADE,
        chunk_id text NOT NULL REFERENCES document_chunks(id) ON DELETE CASCADE UNIQUE,
        abstract_text text NOT NULL,
        model_used text,
        payload_bytes integer NOT NULL CHECK (payload_bytes >= 0),
        latency_ms integer NOT NULL CHECK (latency_ms >= 0),
        input_tokens integer,
        output_tokens integer,
        status text NOT NULL,
        attempt_count integer NOT NULL DEFAULT 1 CHECK (attempt_count >= 0),
        error_type text,
        error_message text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `,
    q`ALTER TABLE document_abstracts ADD COLUMN IF NOT EXISTS abstract_text text`,
    q`ALTER TABLE document_abstracts ADD COLUMN IF NOT EXISTS job_id text`,
    q`ALTER TABLE document_abstracts ADD COLUMN IF NOT EXISTS document_id text`,
    q`ALTER TABLE document_abstracts ADD COLUMN IF NOT EXISTS chunk_id text`,
    q`ALTER TABLE document_abstracts ADD COLUMN IF NOT EXISTS model_used text`,
    q`ALTER TABLE document_abstracts ADD COLUMN IF NOT EXISTS payload_bytes integer CHECK (payload_bytes IS NULL OR payload_bytes >= 0)`,
    q`ALTER TABLE document_abstracts ADD COLUMN IF NOT EXISTS latency_ms integer CHECK (latency_ms IS NULL OR latency_ms >= 0)`,
    q`ALTER TABLE document_abstracts ADD COLUMN IF NOT EXISTS input_tokens integer`,
    q`ALTER TABLE document_abstracts ADD COLUMN IF NOT EXISTS output_tokens integer`,
    q`ALTER TABLE document_abstracts ADD COLUMN IF NOT EXISTS status text`,
    q`ALTER TABLE document_abstracts ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 1 CHECK (attempt_count >= 0)`,
    q`ALTER TABLE document_abstracts ADD COLUMN IF NOT EXISTS error_type text`,
    q`ALTER TABLE document_abstracts ADD COLUMN IF NOT EXISTS error_message text`,
    q`ALTER TABLE document_abstracts ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()`,
    q`ALTER TABLE document_abstracts ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now()`,
    q`CREATE UNIQUE INDEX IF NOT EXISTS idx_document_abstracts_chunk_unique ON document_abstracts(chunk_id)`,
    q`CREATE INDEX IF NOT EXISTS idx_job_documents_job_status ON job_documents(job_id, upload_status)`,
    q`CREATE INDEX IF NOT EXISTS idx_job_documents_job_fingerprint ON job_documents(job_id, fingerprint)`,
    q`CREATE INDEX IF NOT EXISTS idx_document_chunks_job_status ON document_chunks(job_id, upload_status)`,
    q`CREATE INDEX IF NOT EXISTS idx_document_chunks_job_fingerprint ON document_chunks(job_id, fingerprint)`,
    q`CREATE INDEX IF NOT EXISTS idx_document_chunks_abstraction_status ON document_chunks(job_id, abstraction_status)`,
    q`CREATE INDEX IF NOT EXISTS idx_document_chunks_abstraction_lease ON document_chunks(job_id, abstraction_status, abstraction_lease_expires_at)`,
    q`CREATE INDEX IF NOT EXISTS idx_document_chunks_abstraction_retry ON document_chunks(job_id, abstraction_status, abstraction_retry_at)`,
    q`CREATE INDEX IF NOT EXISTS idx_document_chunks_job_order ON document_chunks(job_id, chunk_order)`,
    q`CREATE INDEX IF NOT EXISTS idx_document_chunks_document ON document_chunks(document_id)`,
    q`CREATE INDEX IF NOT EXISTS idx_document_abstracts_job_chunk_order ON document_abstracts(job_id, chunk_id)`,
    q`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS synthesis_plan_id text`,
    q`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS synthesis_merge_worker_id text`,
    q`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS synthesis_merge_lease_expires_at timestamptz`,
    q`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS synthesis_preview_text text`,
    q`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS synthesis_preview_complete boolean NOT NULL DEFAULT false`,
    q`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS synthesis_preview_degraded boolean NOT NULL DEFAULT false`,
    q`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS synthesis_preview_bytes integer NOT NULL DEFAULT 0 CHECK (synthesis_preview_bytes >= 0)`,
    q`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS synthesis_preview_updated_at timestamptz`,
    q`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS synthesis_preview_model_used text`,
    q`ALTER TABLE analysis_jobs ADD COLUMN IF NOT EXISTS synthesis_merge_started boolean NOT NULL DEFAULT false`,
    q`CREATE UNIQUE INDEX IF NOT EXISTS idx_document_chunks_split_child_unique ON document_chunks(job_id, split_parent_chunk_id, fingerprint) WHERE split_parent_chunk_id IS NOT NULL AND fingerprint IS NOT NULL`,
    q`
      CREATE TABLE IF NOT EXISTS synthesis_segments (
        id text PRIMARY KEY,
        job_id text NOT NULL REFERENCES analysis_jobs(id) ON DELETE CASCADE,
        plan_id text NOT NULL,
        segment_index integer NOT NULL CHECK (segment_index >= 0),
        start_sequence_index integer NOT NULL CHECK (start_sequence_index >= 0),
        end_sequence_index integer NOT NULL CHECK (end_sequence_index >= start_sequence_index),
        document_ids jsonb NOT NULL,
        filenames jsonb NOT NULL,
        estimated_bytes integer,
        status text NOT NULL DEFAULT 'pending',
        attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
        summary_text text,
        model_used text,
        input_tokens integer,
        output_tokens integer,
        payload_bytes integer,
        latency_ms integer,
        error_type text,
        error_message text,
        warnings jsonb,
        lease_expires_at timestamptz,
        claimed_at timestamptz,
        worker_id text,
        retry_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        completed_at timestamptz,
        UNIQUE (job_id, plan_id, segment_index)
      )
    `,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS job_id text`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS plan_id text`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS segment_index integer CHECK (segment_index IS NULL OR segment_index >= 0)`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS start_sequence_index integer CHECK (start_sequence_index IS NULL OR start_sequence_index >= 0)`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS end_sequence_index integer`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS document_ids jsonb`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS filenames jsonb`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS estimated_bytes integer`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'pending'`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0)`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS summary_text text`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS model_used text`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS input_tokens integer`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS output_tokens integer`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS payload_bytes integer`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS latency_ms integer`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS error_type text`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS error_message text`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS warnings jsonb`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS claimed_at timestamptz`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS worker_id text`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS retry_at timestamptz`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now()`,
    q`ALTER TABLE synthesis_segments ADD COLUMN IF NOT EXISTS completed_at timestamptz`,
    q`CREATE UNIQUE INDEX IF NOT EXISTS idx_synthesis_segments_job_plan_segment_unique ON synthesis_segments(job_id, plan_id, segment_index)`,
    q`CREATE INDEX IF NOT EXISTS idx_synthesis_segments_job_status ON synthesis_segments(job_id, status)`,
    q`CREATE INDEX IF NOT EXISTS idx_synthesis_segments_lease ON synthesis_segments(job_id, status, lease_expires_at)`,
    q`CREATE INDEX IF NOT EXISTS idx_synthesis_segments_retry ON synthesis_segments(job_id, status, retry_at)`,
    q`
      CREATE TABLE IF NOT EXISTS job_results (
        id text PRIMARY KEY,
        job_id text NOT NULL UNIQUE REFERENCES analysis_jobs(id) ON DELETE CASCADE,
        plan_id text,
        status text NOT NULL,
        final_title_opinion text,
        warnings_json jsonb,
        failed_documents_json jsonb,
        model_used text,
        input_tokens integer,
        output_tokens integer,
        payload_bytes integer,
        synthesis_duration_ms integer,
        generated_at timestamptz NOT NULL DEFAULT now()
      )
    `,
    q`ALTER TABLE job_results ADD COLUMN IF NOT EXISTS job_id text`,
    q`ALTER TABLE job_results ADD COLUMN IF NOT EXISTS plan_id text`,
    q`ALTER TABLE job_results ADD COLUMN IF NOT EXISTS status text`,
    q`ALTER TABLE job_results ADD COLUMN IF NOT EXISTS final_title_opinion text`,
    q`ALTER TABLE job_results ADD COLUMN IF NOT EXISTS warnings_json jsonb`,
    q`ALTER TABLE job_results ADD COLUMN IF NOT EXISTS failed_documents_json jsonb`,
    q`ALTER TABLE job_results ADD COLUMN IF NOT EXISTS model_used text`,
    q`ALTER TABLE job_results ADD COLUMN IF NOT EXISTS input_tokens integer`,
    q`ALTER TABLE job_results ADD COLUMN IF NOT EXISTS output_tokens integer`,
    q`ALTER TABLE job_results ADD COLUMN IF NOT EXISTS payload_bytes integer`,
    q`ALTER TABLE job_results ADD COLUMN IF NOT EXISTS synthesis_duration_ms integer`,
    q`ALTER TABLE job_results ADD COLUMN IF NOT EXISTS generated_at timestamptz NOT NULL DEFAULT now()`,
    q`CREATE UNIQUE INDEX IF NOT EXISTS idx_job_results_job_unique ON job_results(job_id)`,
    q`
      CREATE TABLE IF NOT EXISTS followup_messages (
        id text PRIMARY KEY,
        job_id text NOT NULL REFERENCES analysis_jobs(id) ON DELETE CASCADE,
        question text NOT NULL,
        answer text NOT NULL,
        model_used text,
        input_tokens integer,
        output_tokens integer,
        payload_bytes integer,
        retrieved_document_ids jsonb,
        truncation_warning text,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `,
    q`ALTER TABLE followup_messages ADD COLUMN IF NOT EXISTS job_id text`,
    q`ALTER TABLE followup_messages ADD COLUMN IF NOT EXISTS question text`,
    q`ALTER TABLE followup_messages ADD COLUMN IF NOT EXISTS answer text`,
    q`ALTER TABLE followup_messages ADD COLUMN IF NOT EXISTS model_used text`,
    q`ALTER TABLE followup_messages ADD COLUMN IF NOT EXISTS input_tokens integer`,
    q`ALTER TABLE followup_messages ADD COLUMN IF NOT EXISTS output_tokens integer`,
    q`ALTER TABLE followup_messages ADD COLUMN IF NOT EXISTS payload_bytes integer`,
    q`ALTER TABLE followup_messages ADD COLUMN IF NOT EXISTS retrieved_document_ids jsonb`,
    q`ALTER TABLE followup_messages ADD COLUMN IF NOT EXISTS truncation_warning text`,
    q`ALTER TABLE followup_messages ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()`,
    q`
      UPDATE analysis_jobs j SET uploads_finalized_at = now()
      WHERE uploads_finalized_at IS NULL AND status NOT IN ('created', 'uploading')
        AND EXISTS (SELECT 1 FROM document_chunks c WHERE c.job_id = j.id)
        AND NOT EXISTS (SELECT 1 FROM document_chunks c WHERE c.job_id = j.id AND c.upload_status <> 'uploaded')
    `,
    q`CREATE INDEX IF NOT EXISTS idx_followup_messages_job ON followup_messages(job_id, created_at)`,
    createRateLimitsTable(q),
    q`
      CREATE OR REPLACE FUNCTION save_analysis_plan(job_key text, plan_key text, segments jsonb)
      RETURNS SETOF synthesis_segments LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM id FROM analysis_jobs
          WHERE id = job_key AND status NOT IN ('complete', 'canceled') FOR UPDATE;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'Job is no longer open for planning.' USING ERRCODE = '55000';
        END IF;
        UPDATE analysis_jobs SET synthesis_plan_id = plan_key, synthesis_merge_started = false,
          synthesis_merge_worker_id = NULL, synthesis_merge_lease_expires_at = NULL,
          synthesis_preview_text = NULL, synthesis_preview_complete = false,
          synthesis_preview_degraded = false, synthesis_preview_bytes = 0,
          synthesis_preview_updated_at = NULL, synthesis_preview_model_used = NULL, updated_at = now()
          WHERE id = job_key AND synthesis_plan_id IS DISTINCT FROM plan_key;
        DELETE FROM synthesis_segments WHERE job_id = job_key AND
          (plan_id <> plan_key OR segment_index NOT IN (
            SELECT s.segment_index FROM jsonb_to_recordset(segments) AS s(segment_index integer)
          ));
        DELETE FROM job_results WHERE job_id = job_key AND plan_id IS DISTINCT FROM plan_key;
        RETURN QUERY
          INSERT INTO synthesis_segments (id, job_id, plan_id, segment_index, start_sequence_index,
            end_sequence_index, document_ids, filenames, estimated_bytes, status, attempt_count)
          SELECT s.id, job_key, plan_key, s.segment_index, s.start_sequence_index,
            s.end_sequence_index, s.document_ids, s.filenames, s.estimated_bytes, 'pending', 0
          FROM jsonb_to_recordset(segments) AS s(id text, segment_index integer, start_sequence_index integer,
            end_sequence_index integer, document_ids jsonb, filenames jsonb, estimated_bytes integer)
          ON CONFLICT (job_id, plan_id, segment_index) DO UPDATE SET
            start_sequence_index = EXCLUDED.start_sequence_index, end_sequence_index = EXCLUDED.end_sequence_index,
            document_ids = EXCLUDED.document_ids, filenames = EXCLUDED.filenames,
            estimated_bytes = EXCLUDED.estimated_bytes, updated_at = now()
          RETURNING *;
      END $$
    `,
    q`
      CREATE OR REPLACE FUNCTION finalize_analysis_uploads(job_key text, expected_status text)
      RETURNS SETOF analysis_jobs LANGUAGE plpgsql AS $$
      DECLARE replaced text[];
      BEGIN
        PERFORM id FROM analysis_jobs WHERE id = job_key AND status = expected_status FOR UPDATE;
        IF NOT FOUND THEN RETURN; END IF;
        IF NOT EXISTS (SELECT 1 FROM document_chunks WHERE job_id = job_key) OR EXISTS (
          SELECT 1 FROM document_chunks WHERE job_id = job_key AND
          (upload_status <> 'uploaded' OR (split_parent_chunk_id IS NULL AND abstraction_status <> 'completed'
            AND NOT (abstraction_status = 'failed' AND starts_with(COALESCE(fingerprint, ''), 'continuation:'))
            AND (COALESCE(blob_url, '') = '' OR NOT starts_with(blob_key, 'jobs/' || job_key || '/chunks/' || id || '/'))))
        ) THEN RETURN; END IF;
        -- A document carried over unread is dropped only here, once its replacement is uploaded, and only when
        -- there are at least as many uploads as earlier documents with that name and size.
        WITH docs AS (
          SELECT d.id, d.original_filename, d.size_bytes, starts_with(COALESCE(d.fingerprint, ''), 'continuation:') AS carried
          FROM job_documents d
          WHERE d.job_id = job_key AND EXISTS (SELECT 1 FROM document_chunks c WHERE c.document_id = d.id)
        ), covered AS (
          SELECT original_filename, size_bytes FROM docs GROUP BY original_filename, size_bytes
          HAVING COUNT(*) FILTER (WHERE carried) > 0
            AND COUNT(*) FILTER (WHERE NOT carried) >= COUNT(*) FILTER (WHERE carried)
        )
        SELECT array_agg(docs.id) INTO replaced
        FROM docs JOIN covered USING (original_filename, size_bytes)
        WHERE docs.carried AND EXISTS (
          SELECT 1 FROM document_chunks c WHERE c.document_id = docs.id AND c.abstraction_status = 'failed'
        );
        DELETE FROM job_documents WHERE id = ANY(replaced);
        RETURN QUERY UPDATE analysis_jobs SET status = 'ready', current_phase = 'ready',
          uploads_finalized_at = now(), updated_at = now(),
          total_documents = GREATEST(total_documents - COALESCE(cardinality(replaced), 0), 0),
          total_chunks = (SELECT COUNT(*)::integer FROM document_chunks WHERE job_id = job_key),
          completed_chunks = (SELECT COUNT(*)::integer FROM document_chunks WHERE job_id = job_key)
          WHERE id = job_key RETURNING *;
      END $$
    `,
    q`
      INSERT INTO schema_meta (key, version, updated_at)
      VALUES ('title_analyzer', ${CURRENT_SCHEMA_VERSION}, now())
      ON CONFLICT (key) DO UPDATE SET version = EXCLUDED.version, updated_at = now()
    `,
  ];
}

export function createSchemaEnsurer(sql) {
  let initialized = null;
  return async function ensureSchema() {
    if (!initialized) {
      initialized = (async () => {
        let currentVersion = 0;
        try {
          const rows = await sql`SELECT version FROM schema_meta WHERE key = 'title_analyzer' LIMIT 1`;
          currentVersion = Number(rows?.[0]?.version) || 0;
        } catch (err) {
          if (!isMissingSchemaMetaError(err)) throw err;
        }
        if (currentVersion >= CURRENT_SCHEMA_VERSION) {
          return;
        }
        if (typeof sql.transaction === 'function') {
          try {
            await sql.transaction(txn => [
              txn`SELECT pg_advisory_xact_lock(${SCHEMA_ADVISORY_LOCK_ID})`,
              // Neon batch transactions cannot branch, so the guard aborts by raising. DO blocks take no bind parameters.
              literalQuery(txn, `
                DO $guard$ BEGIN
                  IF to_regclass('schema_meta') IS NOT NULL THEN
                    IF EXISTS (SELECT 1 FROM schema_meta WHERE key = 'title_analyzer' AND version >= ${CURRENT_SCHEMA_VERSION}) THEN
                      RAISE EXCEPTION 'schema already current' USING ERRCODE = '${SCHEMA_ALREADY_CURRENT_CODE}';
                    END IF;
                  END IF;
                END $guard$
              `),
              ...buildDdlQueries(txn),
            ]);
          } catch (err) {
            if (String(err?.code || '') !== SCHEMA_ALREADY_CURRENT_CODE) throw err;
          }
          return;
        }
        for (const stmt of buildDdlQueries(sql)) {
          await stmt;
        }
      })().catch(err => {
        initialized = null;
        throw err;
      });
    }
    await initialized;
  };
}
