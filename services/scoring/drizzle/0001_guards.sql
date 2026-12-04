-- Database-level guards of the scoring service (rationale: see schema.ts). Plain SQL, applied once, in order.

-- Facts that never change once recorded: key versions and their entries, normalisation specs, what a sheet looked
-- like at each revision, and every normalised mark ever computed.
CREATE FUNCTION ph_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only (% refused)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'integrity_constraint_violation';
END $$;
--> statement-breakpoint
CREATE TRIGGER key_sets_append_only BEFORE UPDATE OR DELETE ON key_sets FOR EACH ROW EXECUTE FUNCTION ph_append_only();
--> statement-breakpoint
CREATE TRIGGER key_entries_append_only BEFORE UPDATE OR DELETE ON key_entries FOR EACH ROW EXECUTE FUNCTION ph_append_only();
--> statement-breakpoint
CREATE TRIGGER key_finals_append_only BEFORE UPDATE OR DELETE ON key_finals FOR EACH ROW EXECUTE FUNCTION ph_append_only();
--> statement-breakpoint
CREATE TRIGGER norm_specs_append_only BEFORE UPDATE OR DELETE ON norm_specs FOR EACH ROW EXECUTE FUNCTION ph_append_only();
--> statement-breakpoint
CREATE TRIGGER sheet_revisions_append_only BEFORE UPDATE OR DELETE ON sheet_revisions FOR EACH ROW EXECUTE FUNCTION ph_append_only();
--> statement-breakpoint
CREATE TRIGGER norm_marks_append_only BEFORE UPDATE OR DELETE ON norm_marks FOR EACH ROW EXECUTE FUNCTION ph_append_only();
--> statement-breakpoint

-- INVARIANT 4 (with the primary key): a sheet has ONE score per key version, and that row is only ever replaced
-- by the score of a NEWER revision of the sheet (a re-read), never re-computed from the same input.
CREATE FUNCTION scores_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'scores are never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.sheet_rev <= OLD.sheet_rev THEN
    RAISE EXCEPTION 'sheet % is already scored against key version % (sheet revision %); a score is only replaced by one for a newer revision',
      OLD.sheet_id, OLD.key_version, OLD.sheet_rev USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER scores_guard BEFORE UPDATE OR DELETE ON scores FOR EACH ROW EXECUTE FUNCTION scores_guard();
--> statement-breakpoint

CREATE FUNCTION sheets_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'sheets are never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.exam_id, NEW.sheet_id) IS DISTINCT FROM (OLD.exam_id, OLD.sheet_id) THEN
    RAISE EXCEPTION 'a sheet keeps its identity' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.voided AND NOT NEW.voided THEN
    RAISE EXCEPTION 'sheet % is voided for good', OLD.sheet_id USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.content_rev < OLD.content_rev THEN
    RAISE EXCEPTION 'the content revision of sheet % never goes back', OLD.sheet_id USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER sheets_guard BEFORE UPDATE OR DELETE ON sheets FOR EACH ROW EXECUTE FUNCTION sheets_guard();
--> statement-breakpoint

-- A re-score run only moves forward: RUNNING -> SCORED -> DONE (or FAILED); finished chunks stay finished.
CREATE FUNCTION rescore_runs_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'rescore runs are never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.exam_id, NEW.key_version, NEW.total, NEW.chunks_total) IS DISTINCT FROM (OLD.exam_id, OLD.key_version, OLD.total, OLD.chunks_total) THEN
    RAISE EXCEPTION 'the plan of a rescore run is immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.state IN ('DONE', 'FAILED') AND NEW.state IS DISTINCT FROM OLD.state THEN
    RAISE EXCEPTION 'rescore run % is already %', OLD.run_id, OLD.state USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.state = 'SCORED' AND NEW.state = 'RUNNING' THEN
    RAISE EXCEPTION 'rescore run % cannot go back to RUNNING', OLD.run_id USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.chunks_done < OLD.chunks_done THEN
    RAISE EXCEPTION 'chunks_done never decreases' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER rescore_runs_guard BEFORE UPDATE OR DELETE ON rescore_runs FOR EACH ROW EXECUTE FUNCTION rescore_runs_guard();
--> statement-breakpoint

CREATE FUNCTION rescore_chunks_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'rescore chunks are never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.run_id, NEW.chunk_no, NEW.sheet_lo, NEW.sheet_hi) IS DISTINCT FROM (OLD.run_id, OLD.chunk_no, OLD.sheet_lo, OLD.sheet_hi) THEN
    RAISE EXCEPTION 'the range of a chunk is immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.state = 'DONE' AND NEW.state <> 'DONE' THEN
    RAISE EXCEPTION 'a finished chunk stays finished' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER rescore_chunks_guard BEFORE UPDATE OR DELETE ON rescore_chunks FOR EACH ROW EXECUTE FUNCTION rescore_chunks_guard();
--> statement-breakpoint

-- A normalisation run: once its marks are computed its inputs (digest, statistics, population) are frozen,
-- a finished run stays finished, and the number of emitted batches only grows.
CREATE FUNCTION norm_runs_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'normalisation runs are never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.norm_run_id, NEW.exam_id, NEW.key_version, NEW.spec_version, NEW.final) IS DISTINCT FROM (OLD.norm_run_id, OLD.exam_id, OLD.key_version, OLD.spec_version, OLD.final) THEN
    RAISE EXCEPTION 'what a normalisation run is for cannot change' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.state IN ('DONE', 'FAILED') AND NEW.state IS DISTINCT FROM OLD.state THEN
    RAISE EXCEPTION 'normalisation run % is already %', OLD.norm_run_id, OLD.state USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.computed_at IS NOT NULL AND (NEW.input_digest IS DISTINCT FROM OLD.input_digest OR NEW.stats IS DISTINCT FROM OLD.stats OR NEW.eligible_count IS DISTINCT FROM OLD.eligible_count OR NEW.computed_at IS DISTINCT FROM OLD.computed_at) THEN
    RAISE EXCEPTION 'the inputs of a computed normalisation run are frozen' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.batches_emitted < OLD.batches_emitted THEN
    RAISE EXCEPTION 'batches_emitted never decreases' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER norm_runs_guard BEFORE UPDATE OR DELETE ON norm_runs FOR EACH ROW EXECUTE FUNCTION norm_runs_guard();