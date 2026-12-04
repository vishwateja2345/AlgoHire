-- Database-enforced guards for the departments service (custom migration; drizzle cannot express triggers).
--
-- DEPT-1  A department's feed is gap-free: an entry can only be appended with seq = (highest seq) + 1, so seq runs 1..n
--         whatever the application does; entries are immutable and never deleted (they are the audit trail of what a
--         department was told, and what it can pull to catch up).
-- DEPT-2  Every feed entry has a delivery row: checked when the transaction commits (deferred constraint trigger).
-- DEPT-4  A DELIVERED delivery is terminal: it can never be changed again (so it can never be "delivered twice"), attempts
--         never decrease, and a delivery is never deleted. (DEPT-3 is a CHECK on the table.)
CREATE FUNCTION feed_append_only() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  highest integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT coalesce(max(seq), 0) INTO highest FROM feed WHERE exam_id = NEW.exam_id AND dept_id = NEW.dept_id;
    IF NEW.seq <> highest + 1 THEN
      RAISE EXCEPTION 'feed of %/% must be gap-free: next seq is %, got %', NEW.exam_id, NEW.dept_id, highest + 1, NEW.seq USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'feed entries are immutable: % of %/% seq % refused', TG_OP, OLD.exam_id, OLD.dept_id, OLD.seq USING ERRCODE = 'restrict_violation';
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER feed_append_only BEFORE INSERT OR UPDATE OR DELETE ON feed FOR EACH ROW EXECUTE FUNCTION feed_append_only();
--> statement-breakpoint
CREATE FUNCTION feed_has_delivery() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM deliveries WHERE exam_id = NEW.exam_id AND dept_id = NEW.dept_id AND seq = NEW.seq) THEN
    RAISE EXCEPTION 'feed entry %/% seq % has no delivery row', NEW.exam_id, NEW.dept_id, NEW.seq USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END
$fn$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER feed_has_delivery AFTER INSERT ON feed DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION feed_has_delivery();
--> statement-breakpoint
CREATE FUNCTION deliveries_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'deliveries are never deleted (%/% seq %)', OLD.exam_id, OLD.dept_id, OLD.seq USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.state = 'DELIVERED' THEN
    RAISE EXCEPTION 'delivery %/% seq % is DELIVERED and final', OLD.exam_id, OLD.dept_id, OLD.seq USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'attempts of delivery %/% seq % cannot decrease', OLD.exam_id, OLD.dept_id, OLD.seq USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.exam_id <> OLD.exam_id OR NEW.dept_id <> OLD.dept_id OR NEW.seq <> OLD.seq THEN
    RAISE EXCEPTION 'identity of a delivery cannot change' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$fn$;
--> statement-breakpoint
CREATE TRIGGER deliveries_guard BEFORE UPDATE OR DELETE ON deliveries FOR EACH ROW EXECUTE FUNCTION deliveries_guard();