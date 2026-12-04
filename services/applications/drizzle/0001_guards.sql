-- Database-enforced rules that CHECK constraints cannot express because they need to see the OLD row.
-- Application code follows the same rules, but nothing here depends on it: raw SQL cannot bypass them either.

-- Status machine, immutability of identifiers/timestamps, frozen profile, monotonic photo version, final fee status.
CREATE FUNCTION applications_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF NEW.exam_id IS DISTINCT FROM OLD.exam_id OR NEW.candidate_id IS DISTINCT FROM OLD.candidate_id THEN
    RAISE EXCEPTION 'applications: (exam_id, candidate_id) is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.seeded IS DISTINCT FROM OLD.seeded THEN
    RAISE EXCEPTION 'applications: seeded flag is immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'DRAFT' AND NEW.status = 'SUBMITTED')
    OR (OLD.status = 'SUBMITTED' AND NEW.status IN ('COMPLETE', 'WITHDRAWN'))
    OR (OLD.status = 'COMPLETE' AND NEW.status = 'WITHDRAWN')
  ) THEN
    RAISE EXCEPTION 'applications: illegal status transition % -> %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.roll_no IS NOT NULL AND (NEW.roll_no IS DISTINCT FROM OLD.roll_no OR NEW.roll_seq IS DISTINCT FROM OLD.roll_seq) THEN
    RAISE EXCEPTION 'applications: roll number % is immutable once assigned', OLD.roll_no USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.roll_no IS NULL AND NEW.roll_no IS NOT NULL AND NOT (OLD.status = 'DRAFT' AND NEW.status = 'SUBMITTED') THEN
    RAISE EXCEPTION 'applications: a roll number is assigned only by the DRAFT -> SUBMITTED transition' USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD.submitted_at IS NOT NULL AND NEW.submitted_at IS DISTINCT FROM OLD.submitted_at)
     OR (OLD.completed_at IS NOT NULL AND NEW.completed_at IS DISTINCT FROM OLD.completed_at)
     OR (OLD.withdrawn_at IS NOT NULL AND NEW.withdrawn_at IS DISTINCT FROM OLD.withdrawn_at) THEN
    RAISE EXCEPTION 'applications: submitted_at / completed_at / withdrawn_at are write-once' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status <> 'DRAFT' AND NEW.profile IS DISTINCT FROM OLD.profile THEN
    RAISE EXCEPTION 'applications: the profile is frozen once the application is submitted' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.photo_version < OLD.photo_version THEN
    RAISE EXCEPTION 'applications: photo_version can only increase (% -> %)', OLD.photo_version, NEW.photo_version USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'WITHDRAWN' AND (NEW.photo_version IS DISTINCT FROM OLD.photo_version OR NEW.photo_key IS DISTINCT FROM OLD.photo_key) THEN
    RAISE EXCEPTION 'applications: a withdrawn application cannot change its photo' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.fee_status <> 'PENDING' AND NEW.fee_status IS DISTINCT FROM OLD.fee_status THEN
    RAISE EXCEPTION 'applications: fee_status % is final', OLD.fee_status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER applications_guard BEFORE UPDATE ON applications FOR EACH ROW EXECUTE FUNCTION applications_guard();
--> statement-breakpoint

-- Exams are immutable (so every process may cache them), the completion ledger is append-only, applications are never
-- deleted (a deleted row would leave a hole in the gap-free roll number sequence).
CREATE FUNCTION forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION '%: % is not allowed (immutable / append-only table)', TG_TABLE_NAME, TG_OP USING ERRCODE = 'restrict_violation';
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER exams_immutable BEFORE UPDATE OR DELETE ON exams FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER completed_emitted_append_only BEFORE UPDATE OR DELETE ON completed_emitted FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER applications_no_delete BEFORE DELETE ON applications FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
--> statement-breakpoint

-- The roll counter only moves forward.
CREATE FUNCTION roll_counters_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'roll_counters: a counter is never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.next < OLD.next THEN
    RAISE EXCEPTION 'roll_counters: next can only increase (% -> %)', OLD.next, NEW.next USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER roll_counters_guard BEFORE UPDATE OR DELETE ON roll_counters FOR EACH ROW EXECUTE FUNCTION roll_counters_guard();