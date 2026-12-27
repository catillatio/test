-- Owner-run only after separate approval against the reviewed independent
-- recovery maintenance database. Use psql -X -v ON_ERROR_STOP=1 with the
-- expected_database and expected_cluster_sha256 values from private preflight.
BEGIN;
SET LOCAL lock_timeout='2s';
SET LOCAL statement_timeout='10s';
SET LOCAL search_path=pg_catalog,pg_temp;
SELECT set_config('kingdom.expected_maintenance_database', :'expected_database', true);
SELECT set_config('kingdom.expected_recovery_cluster', :'expected_cluster_sha256', true);

DO $upgrade$
DECLARE
 old_body constant text := '5a6601ba7a235c79a3a12919e6605c4b29ea875db733b805a0df33dedfd1845d';
 new_body constant text := 'c93e7e539235e369a5b17152b422a816e3e9a49ba463644ed9b9c4264d3a13d0';
 target record;
 current_body text;
 definition text;
BEGIN
 IF current_database()<>current_setting('kingdom.expected_maintenance_database')
 OR current_setting('kingdom.expected_recovery_cluster') !~ '^[a-f0-9]{64}$'
 OR encode(sha256(convert_to((SELECT system_identifier::text FROM pg_control_system()),'UTF8')),'hex')
    <>current_setting('kingdom.expected_recovery_cluster')
 OR NOT pg_try_advisory_xact_lock(61824087)
 THEN RAISE EXCEPTION 'Recovery maintenance target mismatch or verification lock held'; END IF;

 SELECT p.*, r.rolname INTO STRICT target
 FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner
 WHERE p.oid='release_observations.record_verified_copy(jsonb)'::regprocedure;
 IF target.rolname<>'kc_retention_owner' OR NOT target.prosecdef
 OR target.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
 THEN RAISE EXCEPTION 'Unexpected registrar function configuration'; END IF;
 current_body:=encode(sha256(convert_to(target.prosrc,'UTF8')),'hex');
 IF current_body=new_body THEN RETURN; END IF;
 IF current_body<>old_body THEN RAISE EXCEPTION 'Unexpected installed registrar definition'; END IF;

 definition:=pg_get_functiondef(target.oid);
 EXECUTE replace(definition,
   '::timestamptz+interval ''1 hour''',
   '::timestamptz+interval ''99 minutes 30 seconds''');
 IF NOT EXISTS(
  SELECT 1 FROM pg_proc p WHERE p.oid=target.oid AND p.proowner=target.proowner
   AND p.proacl IS NOT DISTINCT FROM target.proacl AND p.proconfig=target.proconfig AND p.prosecdef
   AND encode(sha256(convert_to(p.prosrc,'UTF8')),'hex')=new_body
 )
 THEN RAISE EXCEPTION 'Updated registrar definition did not match the reviewed change'; END IF;
END
$upgrade$;
COMMIT;
