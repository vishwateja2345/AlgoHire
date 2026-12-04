-- Money guards enforced by the database itself, whatever the application does (or a SIGKILL interrupts).
--
--  1. ledger_entries is append-only
--  2. a refund can never exceed the charge it refunds (serialised per intent)
--  3. intents: identity/amount immutable, an order is bound once, only legal status transitions (CAPTURED/WAIVED/DUPLICATE are final)
--  4. at COMMIT: a CAPTURED/DUPLICATE intent has exactly one CHARGE entry of the captured amount, a WAIVED one exactly one WAIVER,
--     every other intent has none  (=> "a charge exists iff captured", and a capture without its ledger line cannot commit)
--  5. at COMMIT: a refund request is PROCESSED iff exactly one REFUND ledger entry of its amount exists
--  6. financial rows are never deleted; fee policy versions are immutable

-- 1 ---------------------------------------------------------------------------------------------------------------
CREATE FUNCTION ledger_entries_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only: % of % refused', TG_OP, OLD.ref USING ERRCODE = '23514';
END $$;
--> statement-breakpoint
CREATE FUNCTION ledger_entries_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only: TRUNCATE refused' USING ERRCODE = '23514';
END $$;
--> statement-breakpoint
CREATE TRIGGER ledger_entries_append_only BEFORE UPDATE OR DELETE ON ledger_entries FOR EACH ROW EXECUTE FUNCTION ledger_entries_append_only();
--> statement-breakpoint
CREATE TRIGGER ledger_entries_no_truncate BEFORE TRUNCATE ON ledger_entries FOR EACH STATEMENT EXECUTE FUNCTION ledger_entries_no_truncate();
--> statement-breakpoint

-- 2 ---------------------------------------------------------------------------------------------------------------
CREATE FUNCTION ledger_refund_within_charge() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE charged bigint; refunded bigint;
BEGIN
  IF NEW.kind <> 'REFUND' THEN RETURN NEW; END IF;
  PERFORM 1 FROM intents WHERE id = NEW.intent_id FOR UPDATE;
  SELECT COALESCE(SUM(amount_paise), 0) INTO charged FROM ledger_entries WHERE intent_id = NEW.intent_id AND kind = 'CHARGE';
  SELECT COALESCE(-SUM(amount_paise), 0) INTO refunded FROM ledger_entries WHERE intent_id = NEW.intent_id AND kind = 'REFUND';
  IF refunded - NEW.amount_paise > charged THEN
    RAISE EXCEPTION 'refund of % paise exceeds the charge of intent % (% charged, % already refunded)', -NEW.amount_paise, NEW.intent_id, charged, refunded USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER ledger_refund_within_charge BEFORE INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION ledger_refund_within_charge();
--> statement-breakpoint

-- 3 ---------------------------------------------------------------------------------------------------------------
CREATE FUNCTION intents_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.exam_id <> OLD.exam_id OR NEW.candidate_id <> OLD.candidate_id OR NEW.purpose <> OLD.purpose
     OR NEW.ref_id <> OLD.ref_id OR NEW.obligation_id <> OLD.obligation_id OR NEW.amount_paise <> OLD.amount_paise OR NEW.attempt <> OLD.attempt THEN
    RAISE EXCEPTION 'intent % : identity and amount are immutable', OLD.id USING ERRCODE = '23514';
  END IF;
  IF OLD.order_id IS NOT NULL AND NEW.order_id IS DISTINCT FROM OLD.order_id THEN
    RAISE EXCEPTION 'intent % is already bound to order %', OLD.id, OLD.order_id USING ERRCODE = '23514';
  END IF;
  IF OLD.status IN ('CAPTURED', 'DUPLICATE') AND (NEW.captured_amount_paise IS DISTINCT FROM OLD.captured_amount_paise OR NEW.gateway_ref IS DISTINCT FROM OLD.gateway_ref) THEN
    RAISE EXCEPTION 'intent % : a recorded capture cannot be rewritten', OLD.id USING ERRCODE = '23514';
  END IF;
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  IF (OLD.status, NEW.status) IN (
       ('CREATED', 'PENDING'), ('CREATED', 'CAPTURED'), ('CREATED', 'FAILED'), ('CREATED', 'EXPIRED'), ('CREATED', 'DISPUTED'), ('CREATED', 'DUPLICATE'),
       ('PENDING', 'CAPTURED'), ('PENDING', 'FAILED'), ('PENDING', 'EXPIRED'), ('PENDING', 'DISPUTED'), ('PENDING', 'DUPLICATE'),
       ('DISPUTED', 'CAPTURED'), ('DISPUTED', 'FAILED'), ('DISPUTED', 'DUPLICATE'),
       ('FAILED', 'CAPTURED'), ('FAILED', 'DUPLICATE'), ('EXPIRED', 'CAPTURED'), ('EXPIRED', 'DUPLICATE')
     ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'illegal intent status transition % -> % (intent %)', OLD.status, NEW.status, OLD.id USING ERRCODE = '23514';
END $$;
--> statement-breakpoint
CREATE TRIGGER intents_guard BEFORE UPDATE ON intents FOR EACH ROW EXECUTE FUNCTION intents_guard();
--> statement-breakpoint

-- 4 ---------------------------------------------------------------------------------------------------------------
CREATE FUNCTION check_intent_ledger(p_intent uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE s text; captured int; charges int; waivers int; charged bigint;
BEGIN
  SELECT status, captured_amount_paise INTO s, captured FROM intents WHERE id = p_intent;
  IF s IS NULL THEN RETURN; END IF;
  SELECT count(*) FILTER (WHERE kind = 'CHARGE'), count(*) FILTER (WHERE kind = 'WAIVER'), COALESCE(SUM(amount_paise) FILTER (WHERE kind = 'CHARGE'), 0)
    INTO charges, waivers, charged FROM ledger_entries WHERE intent_id = p_intent;
  IF s IN ('CAPTURED', 'DUPLICATE') THEN
    IF charges <> 1 OR waivers <> 0 OR charged <> captured THEN
      RAISE EXCEPTION 'intent % is % and needs exactly one CHARGE entry of its captured amount (has % charge(s) totalling %, % waiver(s))', p_intent, s, charges, charged, waivers USING ERRCODE = '23514';
    END IF;
  ELSIF s = 'WAIVED' THEN
    IF waivers <> 1 OR charges <> 0 THEN
      RAISE EXCEPTION 'intent % is WAIVED and needs exactly one WAIVER entry (has % waiver(s), % charge(s))', p_intent, waivers, charges USING ERRCODE = '23514';
    END IF;
  ELSIF charges <> 0 OR waivers <> 0 THEN
    RAISE EXCEPTION 'intent % is % but has % charge(s) and % waiver(s) in the ledger', p_intent, s, charges, waivers USING ERRCODE = '23514';
  END IF;
END $$;
--> statement-breakpoint
CREATE FUNCTION intents_ledger_trg() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM check_intent_ledger(NEW.id);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE FUNCTION ledger_intent_trg() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM check_intent_ledger(NEW.intent_id);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER intents_ledger_consistency AFTER INSERT OR UPDATE OF status ON intents DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION intents_ledger_trg();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER ledger_intent_consistency AFTER INSERT ON ledger_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_intent_trg();
--> statement-breakpoint

-- 5 ---------------------------------------------------------------------------------------------------------------
CREATE FUNCTION check_refund_ledger(p_ref text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE s text; amt int; n int; total bigint;
BEGIN
  SELECT status, amount_paise INTO s, amt FROM refund_requests WHERE refund_ref = p_ref;
  IF s IS NULL THEN
    RAISE EXCEPTION 'REFUND ledger entry refund:% has no refund request', p_ref USING ERRCODE = '23514';
  END IF;
  SELECT count(*), COALESCE(-SUM(amount_paise), 0) INTO n, total FROM ledger_entries WHERE ref = 'refund:' || p_ref AND kind = 'REFUND';
  IF s = 'PROCESSED' THEN
    IF n <> 1 OR total <> amt THEN
      RAISE EXCEPTION 'refund % is PROCESSED and needs exactly one REFUND entry of % paise (has % totalling %)', p_ref, amt, n, total USING ERRCODE = '23514';
    END IF;
  ELSIF n <> 0 THEN
    RAISE EXCEPTION 'refund % is % but already has a REFUND ledger entry', p_ref, s USING ERRCODE = '23514';
  END IF;
END $$;
--> statement-breakpoint
CREATE FUNCTION refund_requests_ledger_trg() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM check_refund_ledger(NEW.refund_ref);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE FUNCTION ledger_refund_request_trg() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'REFUND' THEN PERFORM check_refund_ledger(substr(NEW.ref, 8)); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER refund_requests_ledger_consistency AFTER INSERT OR UPDATE OF status ON refund_requests DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refund_requests_ledger_trg();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER ledger_refund_request_consistency AFTER INSERT ON ledger_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_refund_request_trg();
--> statement-breakpoint
CREATE FUNCTION refund_requests_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.refund_ref <> OLD.refund_ref OR NEW.exam_id <> OLD.exam_id OR NEW.candidate_id <> OLD.candidate_id OR NEW.amount_paise <> OLD.amount_paise
     OR NEW.reason <> OLD.reason OR NEW.purpose <> OLD.purpose OR NEW.ref_id <> OLD.ref_id THEN
    RAISE EXCEPTION 'refund % : identity and amount are immutable', OLD.refund_ref USING ERRCODE = '23514';
  END IF;
  IF OLD.intent_id IS NOT NULL AND NEW.intent_id IS DISTINCT FROM OLD.intent_id THEN
    RAISE EXCEPTION 'refund % is already bound to intent %', OLD.refund_ref, OLD.intent_id USING ERRCODE = '23514';
  END IF;
  IF OLD.status <> 'PENDING' AND NEW.status <> OLD.status THEN
    RAISE EXCEPTION 'refund % is % and final', OLD.refund_ref, OLD.status USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER refund_requests_guard BEFORE UPDATE ON refund_requests FOR EACH ROW EXECUTE FUNCTION refund_requests_guard();
--> statement-breakpoint

-- 6 ---------------------------------------------------------------------------------------------------------------
CREATE FUNCTION no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are never deleted', TG_TABLE_NAME USING ERRCODE = '23514';
END $$;
--> statement-breakpoint
CREATE TRIGGER intents_no_delete BEFORE DELETE ON intents FOR EACH ROW EXECUTE FUNCTION no_delete();
--> statement-breakpoint
CREATE TRIGGER obligations_no_delete BEFORE DELETE ON obligations FOR EACH ROW EXECUTE FUNCTION no_delete();
--> statement-breakpoint
CREATE TRIGGER refund_requests_no_delete BEFORE DELETE ON refund_requests FOR EACH ROW EXECUTE FUNCTION no_delete();
--> statement-breakpoint
CREATE FUNCTION fee_policy_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'fee policy versions are immutable: publish a new version instead' USING ERRCODE = '23514';
END $$;
--> statement-breakpoint
CREATE TRIGGER fee_policy_immutable BEFORE UPDATE OR DELETE ON fee_policy FOR EACH ROW EXECUTE FUNCTION fee_policy_immutable();
