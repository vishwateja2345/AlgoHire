-- Reapply the service database isolation rules after restoring a volume.
DO $$
DECLARE
  service text;
  database_owner text;
BEGIN
  FOREACH service IN ARRAY ARRAY[
    'identity', 'applications', 'payments', 'allocation', 'admitcards',
    'scanning', 'keys', 'scoring', 'results', 'lookup', 'notifications',
    'departments', 'ledger'
  ] LOOP
    SELECT pg_get_userbyid(datdba) INTO database_owner FROM pg_database WHERE datname = service;
    IF database_owner IS DISTINCT FROM 'svc_' || service THEN
      RAISE EXCEPTION 'Unexpected owner for service database %', service;
    END IF;
    EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', service);
  END LOOP;
END;
$$;
