-- Database-enforced guards for the results service (custom migration; drizzle cannot express triggers).
--
-- 1. Result rows are write-once: merit / selections / revision_posts can never be UPDATEd, and DELETEd only by the
--    explicit drop/rebuild tool, which names the exam it may touch through the transaction-local setting
--    `ph.row_admin` (set_config('ph.row_admin', <examId>, true)). TRUNCATE is refused.
-- 2. Rows can only be INSERTed into a revision that is being staged (or by that same tool): nothing can be slipped
--    into a sealed, published or withdrawn revision.
-- 3. A revision is a state machine (STAGING -> STAGED -> PUBLISHED -> SUPERSEDED, or -> WITHDRAWN before publication):
--    it is never deleted, a published revision is never edited or un-published, its identity and explanation are
--    immutable and its sealed content (count, digest, tie report) never changes. Publishing requires that every
--    row of the revision exists.
-- 4. Selections never exceed the vacancies sealed with the revision.
CREATE FUNCTION results_rows_immutable() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'result rows are immutable: UPDATE of % (exam %, revision %) refused', TG_TABLE_NAME, OLD.exam_id, OLD.revision
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF coalesce(current_setting('ph.row_admin', true), '') <> OLD.exam_id THEN
    RAISE EXCEPTION 'result rows are immutable: DELETE of % (exam %, revision %) refused', TG_TABLE_NAME, OLD.exam_id, OLD.revision
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION results_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'TRUNCATE of % is refused: results are append-only', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END
$fn$;
--> statement-breakpoint
CREATE FUNCTION results_rows_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  admin text := coalesce(current_setting('ph.row_admin', true), '');
BEGIN
  IF admin <> '' THEN
    IF EXISTS (SELECT 1 FROM new_rows WHERE exam_id <> admin) THEN
      RAISE EXCEPTION 'row administration is limited to exam %', admin USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM new_rows n JOIN revisions r ON r.exam_id = n.exam_id AND r.revision = n.revision WHERE r.status <> 'STAGING') THEN
    RAISE EXCEPTION 'result rows can only be added to a revision that is being staged' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER merit_immutable BEFORE UPDATE OR DELETE ON merit FOR EACH ROW EXECUTE FUNCTION results_rows_immutable();
--> statement-breakpoint
CREATE TRIGGER selections_immutable BEFORE UPDATE OR DELETE ON selections FOR EACH ROW EXECUTE FUNCTION results_rows_immutable();
--> statement-breakpoint
CREATE TRIGGER revision_posts_immutable BEFORE UPDATE OR DELETE ON revision_posts FOR EACH ROW EXECUTE FUNCTION results_rows_immutable();
--> statement-breakpoint
CREATE TRIGGER merit_no_truncate BEFORE TRUNCATE ON merit FOR EACH STATEMENT EXECUTE FUNCTION results_no_truncate();
--> statement-breakpoint
CREATE TRIGGER selections_no_truncate BEFORE TRUNCATE ON selections FOR EACH STATEMENT EXECUTE FUNCTION results_no_truncate();
--> statement-breakpoint
CREATE TRIGGER revision_posts_no_truncate BEFORE TRUNCATE ON revision_posts FOR EACH STATEMENT EXECUTE FUNCTION results_no_truncate();
--> statement-breakpoint
CREATE TRIGGER revisions_no_truncate BEFORE TRUNCATE ON revisions FOR EACH STATEMENT EXECUTE FUNCTION results_no_truncate();
--> statement-breakpoint
CREATE TRIGGER merit_insert_guard AFTER INSERT ON merit REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION results_rows_insert_guard();
--> statement-breakpoint
CREATE TRIGGER selections_insert_guard AFTER INSERT ON selections REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION results_rows_insert_guard();
--> statement-breakpoint
CREATE TRIGGER revision_posts_insert_guard AFTER INSERT ON revision_posts REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION results_rows_insert_guard();
--> statement-breakpoint
CREATE FUNCTION revisions_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  rows_found integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a revision is never deleted (exam %, revision %)', OLD.exam_id, OLD.revision USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.exam_id <> OLD.exam_id OR NEW.revision <> OLD.revision OR NEW.kind <> OLD.kind OR NEW.publish_at <> OLD.publish_at
     OR NEW.norm_run_id <> OLD.norm_run_id OR NEW.key_version <> OLD.key_version OR NEW.spec_version <> OLD.spec_version
     OR NEW.reason IS DISTINCT FROM OLD.reason OR NEW.previous_revision IS DISTINCT FROM OLD.previous_revision
     OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key THEN
    RAISE EXCEPTION 'revision % identity, inputs and explanation are immutable', OLD.revision USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status IN ('WITHDRAWN', 'SUPERSEDED') THEN
    RAISE EXCEPTION 'revision % is % and can no longer change', OLD.revision, OLD.status USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'STAGING' AND NEW.status IN ('STAGED', 'WITHDRAWN'))
    OR (OLD.status = 'STAGED' AND NEW.status IN ('PUBLISHED', 'WITHDRAWN'))
    OR (OLD.status = 'PUBLISHED' AND NEW.status = 'SUPERSEDED')) THEN
    RAISE EXCEPTION 'illegal transition of revision %: % -> %', OLD.revision, OLD.status, NEW.status USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status <> 'STAGING' AND (NEW.count IS DISTINCT FROM OLD.count OR NEW.digest IS DISTINCT FROM OLD.digest
     OR NEW.changed_count <> OLD.changed_count OR NEW.tie_groups <> OLD.tie_groups OR NEW.tie_candidates <> OLD.tie_candidates
     OR NEW.pages_total <> OLD.pages_total) THEN
    RAISE EXCEPTION 'the sealed content of revision % cannot change', OLD.revision USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.lookup_ready AND NOT NEW.lookup_ready THEN
    RAISE EXCEPTION 'revision % was acknowledged by lookup; that cannot be undone', OLD.revision USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'PUBLISHED' AND NEW.published_at IS DISTINCT FROM OLD.published_at THEN
    RAISE EXCEPTION 'the publication time of revision % cannot change', OLD.revision USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'STAGED' AND NEW.status = 'PUBLISHED' THEN
    SELECT count(*) INTO rows_found FROM merit WHERE exam_id = NEW.exam_id AND revision = NEW.revision;
    IF rows_found <> NEW.count THEN
      RAISE EXCEPTION 'revision % cannot be published: % of % merit rows exist (rebuild required)', NEW.revision, rows_found, NEW.count
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER revisions_guard BEFORE UPDATE OR DELETE ON revisions FOR EACH ROW EXECUTE FUNCTION revisions_guard();
--> statement-breakpoint
CREATE FUNCTION selections_within_vacancies() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM (SELECT DISTINCT exam_id, revision, post_id FROM new_rows) n
      JOIN revision_posts p ON p.exam_id = n.exam_id AND p.revision = n.revision AND p.post_id = n.post_id
     WHERE (SELECT count(*) FROM selections s WHERE s.exam_id = n.exam_id AND s.revision = n.revision AND s.post_id = n.post_id) > p.vacancies
  ) THEN
    RAISE EXCEPTION 'selections exceed the vacancies of a post' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER selections_vacancies AFTER INSERT ON selections REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION selections_within_vacancies();
