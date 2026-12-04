-- Allocation invariants that the DATABASE enforces, whoever writes (the service, a repair script, a second replica, a bug).
--
--  1. slots.assigned / ground_assigned / scribe_assigned always equal the real counts of `assignments`: statement-level
--     triggers apply the net change per slot, and slots carries CHECK (assigned <= capacity ...). The first statement that
--     would overfill a slot therefore fails - also when two transactions race: the loser blocks on the slot row, then
--     re-evaluates the counter on the committed value and violates the CHECK.
--  2. A seat number is inside 1..capacity, and `ground` says exactly whether the seat is a ground-floor seat.
--  3. Only ACTIVE applicants hold a seat; assignment_version only goes up (seat_version keeps the high-water mark).
--  4. A candidate is never both seated and "unallocated"; a withdrawn applicant never comes back.
--  5. A cancelled centre has capacity 0 forever and can only be cancelled once it is empty.

CREATE FUNCTION alloc_assignments_inserted() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  bad integer;
BEGIN
  SELECT count(*) INTO bad FROM new_rows n
    LEFT JOIN slots sl ON sl.exam_id = n.exam_id AND sl.centre_id = n.centre_id AND sl.shift = n.shift
   WHERE sl.exam_id IS NULL OR n.seat_no < 1 OR n.seat_no > sl.capacity OR n.ground <> (n.seat_no <= sl.ground_capacity);
  IF bad > 0 THEN
    RAISE EXCEPTION '% assignment(s) point at a missing slot, a seat outside the slot, or carry a wrong ground flag', bad USING ERRCODE = '23514';
  END IF;

  SELECT count(*) INTO bad FROM new_rows n
    LEFT JOIN applicants a ON a.exam_id = n.exam_id AND a.candidate_id = n.candidate_id
   WHERE a.candidate_id IS NULL OR a.status <> 'ACTIVE' OR n.assignment_version <= a.seat_version;
  IF bad > 0 THEN
    RAISE EXCEPTION '% assignment(s) belong to an unknown or withdrawn applicant, or do not carry a newer assignment_version', bad USING ERRCODE = '23514';
  END IF;

  UPDATE slots sl
     SET assigned = sl.assigned + d.n, ground_assigned = sl.ground_assigned + d.g, scribe_assigned = sl.scribe_assigned + d.s
    FROM (SELECT exam_id, centre_id, shift, count(*)::int AS n, (count(*) FILTER (WHERE ground))::int AS g, (count(*) FILTER (WHERE scribe))::int AS s
            FROM new_rows GROUP BY exam_id, centre_id, shift ORDER BY exam_id, centre_id, shift) d
   WHERE sl.exam_id = d.exam_id AND sl.centre_id = d.centre_id AND sl.shift = d.shift;

  DELETE FROM unallocated u USING new_rows n WHERE u.exam_id = n.exam_id AND u.candidate_id = n.candidate_id;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER assignments_ai AFTER INSERT ON assignments
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION alloc_assignments_inserted();
--> statement-breakpoint
CREATE FUNCTION alloc_assignments_deleted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE slots sl
     SET assigned = sl.assigned - d.n, ground_assigned = sl.ground_assigned - d.g, scribe_assigned = sl.scribe_assigned - d.s
    FROM (SELECT exam_id, centre_id, shift, count(*)::int AS n, (count(*) FILTER (WHERE ground))::int AS g, (count(*) FILTER (WHERE scribe))::int AS s
            FROM old_rows GROUP BY exam_id, centre_id, shift ORDER BY exam_id, centre_id, shift) d
   WHERE sl.exam_id = d.exam_id AND sl.centre_id = d.centre_id AND sl.shift = d.shift;

  -- remember the highest version ever issued: the next seat of the same candidate must be strictly newer
  UPDATE applicants a SET seat_version = o.assignment_version
    FROM old_rows o
   WHERE a.exam_id = o.exam_id AND a.candidate_id = o.candidate_id AND a.seat_version < o.assignment_version;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER assignments_ad AFTER DELETE ON assignments
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION alloc_assignments_deleted();
--> statement-breakpoint
CREATE FUNCTION alloc_assignments_updated() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  bad integer;
BEGIN
  SELECT count(*) INTO bad FROM new_rows n
    LEFT JOIN slots sl ON sl.exam_id = n.exam_id AND sl.centre_id = n.centre_id AND sl.shift = n.shift
   WHERE sl.exam_id IS NULL OR n.seat_no < 1 OR n.seat_no > sl.capacity OR n.ground <> (n.seat_no <= sl.ground_capacity);
  IF bad > 0 THEN
    RAISE EXCEPTION '% assignment(s) point at a missing slot, a seat outside the slot, or carry a wrong ground flag', bad USING ERRCODE = '23514';
  END IF;

  UPDATE slots sl
     SET assigned = sl.assigned + d.n, ground_assigned = sl.ground_assigned + d.g, scribe_assigned = sl.scribe_assigned + d.s
    FROM (SELECT exam_id, centre_id, shift, sum(n)::int AS n, sum(g)::int AS g, sum(s)::int AS s
            FROM (SELECT exam_id, centre_id, shift, -1 AS n, CASE WHEN ground THEN -1 ELSE 0 END AS g, CASE WHEN scribe THEN -1 ELSE 0 END AS s FROM old_rows
                  UNION ALL
                  SELECT exam_id, centre_id, shift, 1, CASE WHEN ground THEN 1 ELSE 0 END, CASE WHEN scribe THEN 1 ELSE 0 END FROM new_rows) x
           GROUP BY exam_id, centre_id, shift
          HAVING sum(n) <> 0 OR sum(g) <> 0 OR sum(s) <> 0
           ORDER BY exam_id, centre_id, shift) d
   WHERE sl.exam_id = d.exam_id AND sl.centre_id = d.centre_id AND sl.shift = d.shift;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER assignments_au AFTER UPDATE ON assignments
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION alloc_assignments_updated();
--> statement-breakpoint
CREATE FUNCTION alloc_assignment_row_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.exam_id <> OLD.exam_id OR NEW.candidate_id <> OLD.candidate_id THEN
    RAISE EXCEPTION 'an assignment cannot change owner' USING ERRCODE = '23514';
  END IF;
  IF (NEW.centre_id, NEW.shift, NEW.seat_no) IS DISTINCT FROM (OLD.centre_id, OLD.shift, OLD.seat_no) AND NEW.assignment_version <= OLD.assignment_version THEN
    RAISE EXCEPTION 'assignment_version must increase when the seat changes' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER assignments_row_guard BEFORE UPDATE ON assignments FOR EACH ROW EXECUTE FUNCTION alloc_assignment_row_guard();
--> statement-breakpoint
CREATE FUNCTION alloc_forbid_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'TRUNCATE would desynchronise the slot counters; use DELETE' USING ERRCODE = '0A000';
END $$;
--> statement-breakpoint
CREATE TRIGGER assignments_no_truncate BEFORE TRUNCATE ON assignments FOR EACH STATEMENT EXECUTE FUNCTION alloc_forbid_truncate();
--> statement-breakpoint
CREATE FUNCTION alloc_slot_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.cancelled AND NOT NEW.cancelled THEN
    RAISE EXCEPTION 'slot %/% belongs to a cancelled centre and stays closed', OLD.centre_id, OLD.shift USING ERRCODE = '23514';
  END IF;
  IF NEW.capacity IS DISTINCT FROM OLD.capacity OR NEW.ground_capacity IS DISTINCT FROM OLD.ground_capacity THEN
    IF EXISTS (SELECT 1 FROM assignments a
                WHERE a.exam_id = NEW.exam_id AND a.centre_id = NEW.centre_id AND a.shift = NEW.shift
                  AND (a.seat_no > NEW.capacity OR a.ground <> (a.seat_no <= NEW.ground_capacity))) THEN
      RAISE EXCEPTION 'slot %/% cannot shrink or move its ground floor: seats in use would fall outside it or change floor', NEW.centre_id, NEW.shift USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER slots_guard BEFORE UPDATE ON slots FOR EACH ROW EXECUTE FUNCTION alloc_slot_guard();
--> statement-breakpoint
CREATE FUNCTION alloc_centre_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'CANCELLED' AND (NEW.status <> 'CANCELLED' OR NEW.seats_per_shift <> 0 OR NEW.ground_seats <> 0 OR NEW.scribe_slots <> 0) THEN
    RAISE EXCEPTION 'centre % is cancelled: its capacity stays 0 forever', OLD.centre_id USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'CANCELLED' THEN
    NEW.seats_per_shift := 0;
    NEW.ground_seats := 0;
    NEW.scribe_slots := 0;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER centres_guard BEFORE UPDATE ON centres FOR EACH ROW EXECUTE FUNCTION alloc_centre_guard();
--> statement-breakpoint
-- the centre is the declared capacity per shift; its slots always mirror it (and fail loudly while seats are in use)
CREATE FUNCTION alloc_centre_cascade() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE slots
     SET capacity = NEW.seats_per_shift, ground_capacity = NEW.ground_seats, scribe_capacity = NEW.scribe_slots, cancelled = (NEW.status = 'CANCELLED')
   WHERE exam_id = NEW.exam_id AND centre_id = NEW.centre_id
     AND (capacity, ground_capacity, scribe_capacity, cancelled) IS DISTINCT FROM (NEW.seats_per_shift, NEW.ground_seats, NEW.scribe_slots, (NEW.status = 'CANCELLED'));
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER centres_cascade AFTER UPDATE OF seats_per_shift, ground_seats, scribe_slots, status ON centres
  FOR EACH ROW EXECUTE FUNCTION alloc_centre_cascade();
--> statement-breakpoint
CREATE FUNCTION alloc_applicant_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'WITHDRAWN' AND NEW.status <> 'WITHDRAWN' THEN
    RAISE EXCEPTION 'applicant % withdrew and cannot come back', OLD.candidate_id USING ERRCODE = '23514';
  END IF;
  IF NEW.seat_version < OLD.seat_version THEN
    RAISE EXCEPTION 'seat_version of % cannot go backwards', OLD.candidate_id USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'WITHDRAWN' AND OLD.status <> 'WITHDRAWN' THEN
    IF EXISTS (SELECT 1 FROM assignments a WHERE a.exam_id = NEW.exam_id AND a.candidate_id = NEW.candidate_id) THEN
      RAISE EXCEPTION 'release the seat of % before withdrawing the applicant', OLD.candidate_id USING ERRCODE = '23514';
    END IF;
    DELETE FROM unallocated u WHERE u.exam_id = NEW.exam_id AND u.candidate_id = NEW.candidate_id;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER applicants_guard BEFORE UPDATE ON applicants FOR EACH ROW EXECUTE FUNCTION alloc_applicant_guard();
--> statement-breakpoint
CREATE FUNCTION alloc_unallocated_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM assignments a WHERE a.exam_id = NEW.exam_id AND a.candidate_id = NEW.candidate_id) THEN
    RAISE EXCEPTION 'candidate % holds a seat and cannot be unallocated', NEW.candidate_id USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM applicants a WHERE a.exam_id = NEW.exam_id AND a.candidate_id = NEW.candidate_id AND a.status = 'ACTIVE') THEN
    RAISE EXCEPTION 'candidate % is not an active applicant and cannot be unallocated', NEW.candidate_id USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER unallocated_guard BEFORE INSERT OR UPDATE ON unallocated FOR EACH ROW EXECUTE FUNCTION alloc_unallocated_guard();