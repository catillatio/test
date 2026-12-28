import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readdir} from 'node:fs/promises';
import {alpha} from '../../dist/alpha-rules.js';
import {loadConfig} from '../../dist/config.js';
import {assertPrivateAlphaInitialized} from '../../dist/development.js';
import {expansionLock} from '../../dist/expansion-contract.js';
import {assertInstalledRulesets} from '../../dist/migrate.js';
import {assertErasureFenceSnapshot,assertReviewedSchema} from '../../dist/privacy/erasure.js';
import {assertGraveyardReceipts} from '../../dist/privacy/graveyard.js';
import {realmPolicy} from '../../dist/realm-policy.js';
import {digest,privateDatabase} from './protocol.mjs';
import {readRehearsalEpoch} from './rehearsal-state.mjs';

// Commit to definitions and ACLs on the live cluster, without scanning ordinary
// game history or treating a --no-acl / --no-owner copy as a privilege witness.
const schemaSql=`WITH namespaces AS (
 SELECT oid,nspname,nspowner,nspacl FROM pg_catalog.pg_namespace
 WHERE left(nspname,3)<>'pg_' AND nspname<>'information_schema'
), relations AS (
 SELECT c.*,n.nspname FROM pg_catalog.pg_class c JOIN namespaces n ON n.oid=c.relnamespace
 WHERE c.relkind IN ('r','p','f','v','m','S')
)
SELECT encode(sha256(convert_to(jsonb_build_object(
 'postgresVersion',current_setting('server_version_num'),
 'database',(SELECT jsonb_build_array(datname,datdba,encoding,datlocprovider,datcollate,datctype,datlocale,datacl)
             FROM pg_catalog.pg_database WHERE datname=current_database()),
 'role',current_user,
 'roles',ARRAY(SELECT jsonb_build_array(oid,rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,rolreplication,rolbypassrls)
               FROM pg_catalog.pg_roles WHERE pg_has_role(current_user,oid,'MEMBER') ORDER BY oid),
 'memberships',ARRAY(SELECT to_jsonb(m) FROM pg_catalog.pg_auth_members m
                     WHERE pg_has_role(current_user,m.member,'MEMBER') ORDER BY m.roleid,m.member,m.grantor),
 'roleSettings',ARRAY(SELECT to_jsonb(s) FROM pg_catalog.pg_db_role_setting s
                      WHERE (s.setdatabase=0 OR s.setdatabase=(SELECT oid FROM pg_catalog.pg_database WHERE datname=current_database()))
                        AND (s.setrole=0 OR pg_has_role(current_user,nullif(s.setrole,0),'MEMBER')) ORDER BY s.setdatabase,s.setrole),
 'schemas',ARRAY(SELECT to_jsonb(n) FROM namespaces n ORDER BY n.nspname),
 'extensions',ARRAY(SELECT to_jsonb(e) FROM pg_catalog.pg_extension e ORDER BY e.extname),
 'relations',ARRAY(SELECT jsonb_build_array(r.nspname,r.relname,r.relkind,r.relpersistence,r.relowner,r.relacl,r.relrowsecurity,
                    r.relforcerowsecurity,r.relreplident,r.reloptions,pg_get_partkeydef(r.oid),
                    CASE WHEN r.relkind IN ('v','m') THEN pg_get_viewdef(r.oid,false) END,
                    pg_get_expr(r.relpartbound,r.oid)) FROM relations r ORDER BY r.nspname,r.relname),
 'columns',ARRAY(SELECT jsonb_build_array(r.nspname,r.relname,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod),
                  a.attnotnull,a.attidentity,a.attgenerated,a.attcollation,a.attacl,pg_get_expr(d.adbin,d.adrelid))
                 FROM relations r JOIN pg_catalog.pg_attribute a ON a.attrelid=r.oid
                 LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=r.oid AND d.adnum=a.attnum
                 WHERE a.attnum>0 AND NOT a.attisdropped ORDER BY r.nspname,r.relname,a.attnum),
 'constraints',ARRAY(SELECT jsonb_build_array(n.nspname,k.conname,k.conrelid,k.contypid,k.convalidated,pg_get_constraintdef(k.oid,false))
                     FROM pg_catalog.pg_constraint k JOIN namespaces n ON n.oid=k.connamespace ORDER BY n.nspname,k.oid),
 'indexes',ARRAY(SELECT jsonb_build_array(r.nspname,r.relname,i.indisvalid,i.indisready,i.indislive,pg_get_indexdef(i.indexrelid))
                 FROM relations r JOIN pg_catalog.pg_index i ON i.indrelid=r.oid ORDER BY r.nspname,r.relname,i.indexrelid),
 'triggers',ARRAY(SELECT jsonb_build_array(r.nspname,r.relname,t.tgname,t.tgenabled,pg_get_triggerdef(t.oid,false))
                  FROM relations r JOIN pg_catalog.pg_trigger t ON t.tgrelid=r.oid ORDER BY r.nspname,r.relname,t.tgname),
 'eventTriggers',ARRAY(SELECT to_jsonb(e) FROM pg_catalog.pg_event_trigger e ORDER BY e.evtname),
 'policies',ARRAY(SELECT to_jsonb(p) FROM pg_catalog.pg_policy p JOIN relations r ON r.oid=p.polrelid ORDER BY p.polrelid,p.polname),
 'functions',ARRAY(SELECT jsonb_build_array(n.nspname,p.proname,p.proowner,p.proacl,p.proconfig,p.prosecdef,p.prokind,
                    pg_get_function_identity_arguments(p.oid),
                    CASE WHEN p.prokind<>'a' THEN pg_get_functiondef(p.oid) END,to_jsonb(a))
                   FROM pg_catalog.pg_proc p JOIN namespaces n ON n.oid=p.pronamespace
                   LEFT JOIN pg_catalog.pg_aggregate a ON a.aggfnoid=p.oid ORDER BY n.nspname,p.oid),
 'types',ARRAY(SELECT jsonb_build_array(to_jsonb(t),ARRAY(SELECT to_jsonb(e) FROM pg_catalog.pg_enum e
                WHERE e.enumtypid=t.oid ORDER BY e.enumsortorder)) FROM pg_catalog.pg_type t
               JOIN namespaces n ON n.oid=t.typnamespace ORDER BY t.oid),
 'defaultPrivileges',ARRAY(SELECT to_jsonb(d) FROM pg_catalog.pg_default_acl d ORDER BY d.defaclrole,d.defaclnamespace,d.defaclobjtype),
 'sequences',ARRAY(SELECT to_jsonb(s) FROM pg_catalog.pg_sequence s JOIN relations r ON r.oid=s.seqrelid ORDER BY r.nspname,r.relname),
 'inheritance',ARRAY(SELECT to_jsonb(i) FROM pg_catalog.pg_inherits i JOIN relations r ON r.oid=i.inhrelid ORDER BY i.inhrelid,i.inhseqno)
)::text,'UTF8')),'hex') AS digest`;

async function assertInstalledMigrations(sql){
 const expected=(await readdir(new URL('../../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort();
 assert.ok(expected.length>0);
 const {rows}=await sql.query('SELECT name FROM public.schema_migrations');
 assert.deepEqual(rows.map(row=>row.name).sort(),expected,'Installed migration versions differ from the candidate.');
}

async function assertMilestones(sql){
 for(const milestone of alpha.progression.milestones??[]){
  const {rows:[row]}=await sql.query(`SELECT EXISTS(SELECT 1 FROM public.characters c
   WHERE c.account_id IS NOT NULL AND c.attained_level >= $1
   AND NOT EXISTS(SELECT 1 FROM public.progression_awards a WHERE a.character_id=c.id AND a.award_id=$2)) AS missing`,
   [milestone.level,milestone.id]);
  assert.equal(row.missing,false,'The realm still needs milestone reconciliation.');
 }
}

async function inspect(db,env,expected){
 const config=loadConfig(env);
 const source=privateDatabase(config.databaseUrl);
 const sql=await db.connect();
 let expansionLockHeld=false,migrationLockHeld=false;
 try{
  // Session-scoped locks precede the snapshot. A transaction-scoped lock can
  // take its snapshot before the lock is acquired. Ordinary writers also use
  // the expansion lock in shared mode and may continue throughout inspection.
  const {rows:[locked]}=await sql.query(`SELECT pg_catalog.pg_try_advisory_lock_shared($1) AS expansion,
    pg_catalog.pg_try_advisory_lock_shared(61824004) AS migration`,[expansionLock]);
  expansionLockHeld=locked.expansion===true;
  migrationLockHeld=locked.migration===true;
  assert.ok(expansionLockHeld&&migrationLockHeld,'Database maintenance is in progress.');
  await sql.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await sql.query("SET LOCAL statement_timeout='20s'; SET LOCAL transaction_timeout='120s'; SET LOCAL TIME ZONE 'UTC'");
  const {rows:[identity]}=await sql.query(`SELECT current_user AS role,session_user AS session_role,current_database() AS database,
   current_schemas(false)::text[] AS explicit_schemas,current_setting('transaction_read_only') AS read_only,
   current_setting('server_version_num')::int AS version`);
  assert.equal(identity.read_only,'on');
  assert.equal(identity.database,source.name);
  assert.equal(identity.role,decodeURIComponent(source.url.username));
  assert.equal(identity.session_role,identity.role);
  assert.deepEqual(identity.explicit_schemas,['public'],'Unexpected runtime schema resolution.');
  assert.equal(Math.floor(identity.version/10_000),18,'PostgreSQL 18 compatibility must be reviewed.');
  // Keep the application schema current while implicitly prioritizing pg_catalog.
  await sql.query('SET LOCAL search_path=public,pg_temp');
  await assertInstalledMigrations(sql);
  const {rows:[catalog]}=await sql.query(schemaSql);
  assert.match(catalog.digest,digest);
  const realm=await realmPolicy(sql);
  const schemaDigest=createHash('sha256').update(JSON.stringify({catalog:catalog.digest,realm,
   runtime:{privateAlpha:config.privateAlpha,secureCookies:config.secureCookies,npcSponsorshipEnabled:config.npcSponsorshipEnabled,
    livingBotEconomyEnabled:config.livingBotEconomyEnabled,livingBotCombatEnabled:config.livingBotCombatEnabled,
    developmentBotsEnabled:config.developmentBotsEnabled,developmentBotRecruitmentEnabled:config.developmentBotRecruitmentEnabled,
    developmentBotBountiesEnabled:config.developmentBotBountiesEnabled,graveyardIncome:env.KINGDOM_GRAVEYARD_INCOME_ENABLED==='1',
    erasureRequired:env.KINGDOM_ERASURE_RECONCILIATION_REQUIRED==='1',erasureScope:env.KINGDOM_ERASURE_SCOPE_DIGEST,
    erasureVerifyKey:env.KINGDOM_ERASURE_VERIFY_KEY,graveyardVerifyKey:env.KINGDOM_GRAVEYARD_VERIFY_KEY}})).digest('hex');
  if(expected)assert.equal(schemaDigest,expected.schemaDigest,'Live schema, privileges or runtime policy drifted.');
  await assertReviewedSchema(sql);
  await assertInstalledRulesets(sql);
  await assertMilestones(sql);
  if(config.privateAlpha)await assertPrivateAlphaInitialized(sql);
  const erasureRequired=env.KINGDOM_ERASURE_RECONCILIATION_REQUIRED==='1';
  if(erasureRequired)assert.ok(env.KINGDOM_ERASURE_JOURNAL_URL,'The independent erasure journal reader is required.');
  await assertErasureFenceSnapshot(sql,{required:erasureRequired,publicKey:env.KINGDOM_ERASURE_VERIFY_KEY,
   journalUrl:env.KINGDOM_ERASURE_JOURNAL_URL,journalToken:env.KINGDOM_ERASURE_JOURNAL_READ_TOKEN,journalScope:env.KINGDOM_ERASURE_SCOPE_DIGEST});
  const world=(await sql.query(`SELECT EXISTS(SELECT 1 FROM public.abandoned_kingdoms) OR
   EXISTS(SELECT 1 FROM public.graveyard_operations) AS populated`)).rows[0];
  if(world.populated){
   assert.ok(env.KINGDOM_GRAVEYARD_VERIFY_KEY,'Independent population verification key required.');
   await assertGraveyardReceipts(sql,env.KINGDOM_GRAVEYARD_VERIFY_KEY);
  }
  const sourceState=await readRehearsalEpoch(sql);
  if(expected)assert.equal(sourceState,expected.sourceState,'Live recovery epoch changed after independent verification.');
  return {schemaDigest,sourceState};
 }finally{
  let discard=true;
  try{
   await sql.query('ROLLBACK');
   if(migrationLockHeld)await sql.query('SELECT pg_catalog.pg_advisory_unlock_shared(61824004)');
   if(expansionLockHeld)await sql.query('SELECT pg_catalog.pg_advisory_unlock_shared($1)',[expansionLock]);
   discard=false;
  }finally{sql.release(discard);}
 }
}

export function readApplicationState(db,env=process.env){
 return inspect(db,env);
}

export function assertApplicationState(db,env,expected){
 assert.match(expected?.schemaDigest??'',digest);
 assert.match(expected?.sourceState??'',digest);
 return inspect(db,env,expected);
}
