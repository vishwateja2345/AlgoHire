-- Guard rails that make the read-model invariants a property of the database, not of the application.

-- result_rows -> result_revisions.received is derived by the database: it follows inserts and deletes of rows, whoever performs them.
CREATE FUNCTION lookup_result_rows_received_ins() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE result_revisions rv SET received = rv.received + n.c, updated_at = now()
    FROM (SELECT exam_id, revision, count(*)::int AS c FROM new_rows GROUP BY exam_id, revision) n
   WHERE rv.exam_id = n.exam_id AND rv.revision = n.revision;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE FUNCTION lookup_result_rows_received_del() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE result_revisions rv SET received = rv.received - n.c, updated_at = now()
    FROM (SELECT exam_id, revision, count(*)::int AS c FROM old_rows GROUP BY exam_id, revision) n
   WHERE rv.exam_id = n.exam_id AND rv.revision = n.revision;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER lookup_result_rows_received_ins AFTER INSERT ON result_rows
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION lookup_result_rows_received_ins();
--> statement-breakpoint
CREATE TRIGGER lookup_result_rows_received_del AFTER DELETE ON result_rows
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION lookup_result_rows_received_del();
--> statement-breakpoint

-- A sealed revision never changes its announced minute, size or digest; a withdrawn revision never comes back.
CREATE FUNCTION lookup_result_revisions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'WITHDRAWN' AND NEW.status <> 'WITHDRAWN' THEN
    RAISE EXCEPTION 'result revision %/% is withdrawn and can never be restored', OLD.exam_id, OLD.revision USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'READY' AND NEW.status = 'STAGING' THEN
    RAISE EXCEPTION 'result revision %/% is READY and cannot go back to STAGING', OLD.exam_id, OLD.revision USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD.publish_at IS NOT NULL AND NEW.publish_at IS DISTINCT FROM OLD.publish_at)
     OR (OLD.count IS NOT NULL AND NEW.count IS DISTINCT FROM OLD.count)
     OR (OLD.digest IS NOT NULL AND NEW.digest IS DISTINCT FROM OLD.digest)
     OR (OLD.kind IS NOT NULL AND NEW.kind IS DISTINCT FROM OLD.kind) THEN
    RAISE EXCEPTION 'result revision %/% is sealed: publish_at, count, digest and kind cannot change', OLD.exam_id, OLD.revision USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER lookup_result_revisions_guard BEFORE UPDATE ON result_revisions
  FOR EACH ROW EXECUTE FUNCTION lookup_result_revisions_guard();
--> statement-breakpoint

-- A card token is bound to its candidate and version, and once invalidated / superseded it can never be valid again
-- (status is generated from these facts, so removing a fact would resurrect the token).
CREATE FUNCTION lookup_card_versions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.exam_id <> OLD.exam_id OR NEW.candidate_id <> OLD.candidate_id OR NEW.version <> OLD.version THEN
    RAISE EXCEPTION 'card token % is bound to its candidate and version', OLD.token USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD.invalidated_at IS NOT NULL AND NEW.invalidated_at IS NULL)
     OR (OLD.superseded_at IS NOT NULL AND NEW.superseded_at IS NULL)
     OR (OLD.reason = 'WITHDRAWN' AND NEW.reason IS DISTINCT FROM 'WITHDRAWN') THEN
    RAISE EXCEPTION 'card token % was invalidated and can never be valid again', OLD.token USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER lookup_card_versions_guard BEFORE UPDATE ON card_versions
  FOR EACH ROW EXECUTE FUNCTION lookup_card_versions_guard();
--> statement-breakpoint

-- Only the newest version of a candidate's card may be VALID. Checked at commit against the row's CURRENT state (a deferred trigger
-- sees the row image of the statement that queued it, which a later statement of the same transaction may have changed).
CREATE FUNCTION lookup_card_versions_newest_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM card_versions v
     WHERE v.exam_id = NEW.exam_id AND v.token = NEW.token AND v.status = 'VALID'
       AND EXISTS (SELECT 1 FROM card_versions o WHERE o.exam_id = v.exam_id AND o.candidate_id = v.candidate_id AND o.version > v.version)
  ) THEN
    RAISE EXCEPTION 'card token % (v%) is VALID although a newer card version exists', NEW.token, NEW.version USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER lookup_card_versions_newest_only AFTER INSERT OR UPDATE ON card_versions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lookup_card_versions_newest_only();