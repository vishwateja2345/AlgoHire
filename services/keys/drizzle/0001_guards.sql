-- Database-level guards of the keys service (rationale: see schema.ts). Plain SQL, applied once, in order.

CREATE FUNCTION ph_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only (% refused)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'integrity_constraint_violation';
END $$;
--> statement-breakpoint
CREATE TRIGGER key_entries_append_only BEFORE UPDATE OR DELETE ON key_entries FOR EACH ROW EXECUTE FUNCTION ph_append_only();
--> statement-breakpoint
CREATE TRIGGER key_changes_append_only BEFORE UPDATE OR DELETE ON key_changes FOR EACH ROW EXECUTE FUNCTION ph_append_only();
--> statement-breakpoint

-- A published key version never changes; the only thing that may happen to it is its (permanent) finalisation.
CREATE FUNCTION key_versions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'key_versions is append-only (DELETE refused)' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.exam_id, NEW.version, NEW.status, NEW.based_on, NEW.reason, NEW.created_by, NEW.published_at, NEW.objection_deadline, NEW.shift_count, NEW.question_count, NEW.forced)
     IS DISTINCT FROM
     (OLD.exam_id, OLD.version, OLD.status, OLD.based_on, OLD.reason, OLD.created_by, OLD.published_at, OLD.objection_deadline, OLD.shift_count, OLD.question_count, OLD.forced) THEN
    RAISE EXCEPTION 'a published key version is immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.finalised_at IS NOT NULL AND NEW.finalised_at IS DISTINCT FROM OLD.finalised_at THEN
    RAISE EXCEPTION 'the finalisation of key version % is permanent', OLD.version USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER key_versions_guard BEFORE UPDATE OR DELETE ON key_versions FOR EACH ROW EXECUTE FUNCTION key_versions_guard();
--> statement-breakpoint

-- A version is a COMPLETE snapshot: shifts x questions entries, every shift numbered 1..questions. Checked at COMMIT
-- (deferred) so the version row and its entries can be inserted in either order inside one transaction.
CREATE FUNCTION key_versions_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  total integer;
  shifts integer;
  bad integer;
BEGIN
  SELECT count(*), count(DISTINCT shift) INTO total, shifts FROM key_entries WHERE exam_id = NEW.exam_id AND version = NEW.version;
  IF total <> NEW.shift_count * NEW.question_count OR shifts <> NEW.shift_count THEN
    RAISE EXCEPTION 'key version %/% holds % entries over % shifts, expected % shifts x % questions',
      NEW.exam_id, NEW.version, total, shifts, NEW.shift_count, NEW.question_count USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO bad FROM (
    SELECT shift FROM key_entries WHERE exam_id = NEW.exam_id AND version = NEW.version
    GROUP BY shift HAVING count(*) <> NEW.question_count OR min(q) <> 1 OR max(q) <> NEW.question_count
  ) b;
  IF bad > 0 THEN
    RAISE EXCEPTION 'key version %/%: every shift must hold questions 1..%', NEW.exam_id, NEW.version, NEW.question_count USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER key_versions_complete AFTER INSERT ON key_versions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION key_versions_complete();
--> statement-breakpoint

-- An objection is decided exactly once: AWAITING_PAYMENT -> FILED -> UPHELD | REJECTED, and then it is frozen.
CREATE FUNCTION objections_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'objections are never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.status IN ('UPHELD', 'REJECTED') THEN
    RAISE EXCEPTION 'objection % is already decided (%)', OLD.objection_id, OLD.status USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.seq, NEW.objection_id, NEW.exam_id, NEW.batch_id, NEW.candidate_id, NEW.roll_no, NEW.shift, NEW.q, NEW.claimed, NEW.reason, NEW.fee_paise, NEW.filed_against_version, NEW.created_at)
     IS DISTINCT FROM
     (OLD.seq, OLD.objection_id, OLD.exam_id, OLD.batch_id, OLD.candidate_id, OLD.roll_no, OLD.shift, OLD.q, OLD.claimed, OLD.reason, OLD.fee_paise, OLD.filed_against_version, OLD.created_at) THEN
    RAISE EXCEPTION 'the content of an objection is immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.status <> OLD.status
     AND NOT ((OLD.status = 'AWAITING_PAYMENT' AND NEW.status = 'FILED') OR (OLD.status = 'FILED' AND NEW.status IN ('UPHELD', 'REJECTED'))) THEN
    RAISE EXCEPTION 'illegal objection transition % -> %', OLD.status, NEW.status USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER objections_guard BEFORE UPDATE OR DELETE ON objections FOR EACH ROW EXECUTE FUNCTION objections_guard();
--> statement-breakpoint

-- A batch is paid once (AWAITING_PAYMENT -> PAID) and never changes afterwards.
CREATE FUNCTION objection_batches_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'objection batches are never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.status = 'PAID' THEN
    RAISE EXCEPTION 'objection batch % is already paid', OLD.batch_id USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.batch_id, NEW.exam_id, NEW.candidate_id, NEW.roll_no, NEW.shift, NEW.amount_paise, NEW.filed_against_version, NEW.created_at)
     IS DISTINCT FROM
     (OLD.batch_id, OLD.exam_id, OLD.candidate_id, OLD.roll_no, OLD.shift, OLD.amount_paise, OLD.filed_against_version, OLD.created_at) THEN
    RAISE EXCEPTION 'the content of an objection batch is immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER objection_batches_guard BEFORE UPDATE OR DELETE ON objection_batches FOR EACH ROW EXECUTE FUNCTION objection_batches_guard();