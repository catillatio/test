import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readdir,rm,writeFile} from 'node:fs/promises';
import {registerHooks} from 'node:module';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const inspector=new URL('../deployment/release/application-state.mjs',import.meta.url);
const catalog=new URL('../deployment/release/application-catalog.mjs',import.meta.url);
const dependencies=new Map([
 ['../../dist/alpha-rules.js',`export const alpha={progression:{milestones:[{level:10,id:'ten'}]}};`],
 ['../../dist/config.js',`export function loadConfig(env){return {databaseUrl:env.DATABASE_URL,privateAlpha:true};}`],
 ['../../dist/development.js',`export async function assertPrivateAlphaInitialized(sql){await sql.query('SELECT initialized');}`],
 ['../../dist/expansion-contract.js',`export const expansionLock=61824051;`],
 ['../../dist/migrate.js',`export async function assertInstalledRulesets(sql){await sql.query('SELECT rulesets');}`],
 ['../../dist/privacy/erasure.js',`export async function assertReviewedSchema(sql){await sql.query('SELECT reviewed');}
  export async function assertErasureFenceSnapshot(sql){await sql.query('SELECT erasure');}`],
 ['../../dist/privacy/graveyard.js',`export async function assertGraveyardReceipts(sql){await sql.query('SELECT graveyard');}`],
 ['../../dist/realm-policy.js',`export async function realmPolicy(sql){return (await sql.query('SELECT realm')).rows[0];}`],
 ['./rehearsal-state.mjs',`export async function readRehearsalEpoch(sql){return (await sql.query('SELECT epoch')).rows[0].value;}`]
]);
const hooks=registerHooks({resolve(specifier,context,next){
 const substitute=dependencies.get(specifier);
 if((context.parentURL===inspector.href||context.parentURL===catalog.href)&&substitute)return {url:'data:text/javascript,'+encodeURIComponent(substitute),shortCircuit:true};
 return next(specifier,context);
}});
const {readApplicationState,assertApplicationState}=await import(inspector.href);
hooks.deregister();

const migrations=(await readdir(new URL('../migrations/',import.meta.url))).filter(name=>name.endsWith('.sql')).sort();
const env={DATABASE_URL:'postgres://runtime:fixture@source.railway.internal/kingdoms',KINGDOM_GRAVEYARD_VERIFY_KEY:'fixture-public-key'};
function fixture(overrides={}){
 const statements=[];
 let inSnapshot=false,released;
 const sql={
  async query(query){
   statements.push(query);
   if(query.includes('pg_try_advisory_lock_shared'))return {rows:[{expansion:true,migration:true,...overrides.locks}]};
   if(query==='BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'){inSnapshot=true;return;}
   if(query==='ROLLBACK'){inSnapshot=false;return;}
   if(query.includes('pg_advisory_unlock_shared')){
    assert.equal(inSnapshot,false);
    if(overrides.cleanupFails)throw new Error('Fixture lost its connection during cleanup.');
    return;
   }
   assert.equal(inSnapshot,true,'All compatibility and privacy statements require the same read-only snapshot.');
   if(query.startsWith('SET LOCAL '))return;
   if(query.includes('session_role'))return {rows:[{database:'kingdoms',role:'runtime',session_role:'runtime',explicit_schemas:['public'],read_only:'on',version:180007,...overrides.identity}]};
   if(query==='SELECT name FROM public.schema_migrations')return {rows:(overrides.migrations??migrations).map(name=>({name}))};
   if(query.startsWith('WITH namespaces AS'))return {rows:[{digest:overrides.catalog??'a'.repeat(64)}]};
   if(overrides.realmQueries?.has(query))return {rows:overrides.realmQueries.get(query)};
   if(query==='SELECT realm')return {rows:[{expanded:false,...overrides.realm}]};
   if(query.includes("csrf_token LIKE 'password-recovery:%'"))return {rows:[{pending:overrides.pendingRecovery??false}]};
   if(query.includes('public.progression_awards'))return {rows:[{missing:overrides.missingAward??false}]};
   if(query.includes('public.abandoned_kingdoms'))return {rows:[{populated:true}]};
   if(query==='SELECT epoch')return {rows:[{value:overrides.epoch??'b'.repeat(64)}]};
   assert.ok(['SELECT initialized','SELECT rulesets','SELECT reviewed','SELECT erasure','SELECT graveyard'].includes(query),query);
  },
  release(discard){released=discard;}
 };
 return {db:{async connect(){return sql;}},statements,get released(){return released;}};
}

test('application-only compatibility uses one read-only runtime snapshot and releases inspection locks',async()=>{
 const observed=fixture();
 const baseline=await readApplicationState(observed.db,env);
 assert.deepEqual(Object.keys(baseline),['schemaDigest','sourceState']);
 const legacyDigest=createHash('sha256').update(JSON.stringify({catalog:'a'.repeat(64),realm:{expanded:false},
  runtime:{privateAlpha:true,graveyardIncome:false,erasureRequired:false,graveyardVerifyKey:env.KINGDOM_GRAVEYARD_VERIFY_KEY}})).digest('hex');
 assert.equal(baseline.schemaDigest,legacyDigest);
 assert.equal(baseline.sourceState,'b'.repeat(64));
 const gate=fixture();
 assert.deepEqual(await assertApplicationState(gate.db,env,baseline),baseline);
 assert.ok(gate.statements.indexOf('SELECT rulesets')<gate.statements.indexOf('SELECT epoch'));
 assert.ok(gate.statements.includes('SELECT reviewed')&&gate.statements.includes('SELECT erasure')&&gate.statements.includes('SELECT graveyard'));
 assert.equal(gate.statements.filter(query=>query.startsWith('BEGIN')).length,1);
 assert.deepEqual(gate.statements.slice(-3),['ROLLBACK','SELECT pg_catalog.pg_advisory_unlock_shared(61824004)','SELECT pg_catalog.pg_advisory_unlock_shared($1)']);
 assert.equal(gate.released,false);
});

test('application-only compatibility denies runtime, schema, data maintenance and recovery drift without migrating',async()=>{
 const baseline=await readApplicationState(fixture().db,env);
 for(const [overrides,message] of [
  [{locks:{migration:false}},/maintenance/],
  [{identity:{explicit_schemas:['unreviewed','public']}},/schema resolution/],
  [{identity:{read_only:'off'}},/on/],
  [{migrations:migrations.slice(0,-1)},/migration versions/],
  [{catalog:'f'.repeat(64)},/schema, privileges/],
  [{realm:{expanded:true}},/runtime policy drifted/],
  [{missingAward:true},/milestone reconciliation/],
  [{epoch:'f'.repeat(64)},/recovery epoch/]
 ]){
  const gate=fixture(overrides);
  await assert.rejects(assertApplicationState(gate.db,env,baseline),message);
  assert.equal(gate.released,false);
  assert.equal(gate.statements.some(query=>/\b(?:CREATE|ALTER|REVOKE|INSERT|UPDATE|DELETE)\b/.test(query)),false);
 }
 const interrupted=fixture({cleanupFails:true});
 await assert.rejects(assertApplicationState(interrupted.db,env,baseline),/lost its connection/);
 assert.equal(interrupted.released,true);
});

test('bootstrap stops in its read-only snapshot if an outstanding recovery link would prevent reverse',async()=>{
 const baseline=await readApplicationState(fixture().db,env);
 const pending=fixture({pendingRecovery:true});
 await assert.rejects(assertApplicationState(pending.db,env,{...baseline,requireNoActiveRecovery:true}),/outstanding password recovery/);
 assert.equal(pending.released,false);
 const clean=fixture();
 assert.deepEqual(await assertApplicationState(clean.db,env,{...baseline,requireNoActiveRecovery:true}),baseline);
 assert.ok(clean.statements.findIndex(query=>query.includes("csrf_token LIKE 'password-recovery:%'"))<clean.statements.indexOf('ROLLBACK'));
});

test('the readable catalog observer uses only the scoped native read-only connection and emits a catalog digest',async t=>{
 const {buildApplicationCatalog,applicationCatalogVariables}=await import('../deployment/release/build-application-catalog.mjs');
 const {applicationCatalogSql}=await import('../deployment/release/application-catalog.mjs');
 const scope={projectId:'11111111-1111-4111-8111-111111111111',deploymentId:'22222222-2222-4222-8222-222222222222',
  environmentId:'33333333-3333-4333-8333-333333333333',serviceId:'44444444-4444-4444-8444-444444444444',
  liveSha:'c'.repeat(40),inspectorSha:'d'.repeat(40),
  image:'ghcr.io/catillatio/kingdom-come-deploy-canary@sha256:'+'e'.repeat(64),sourceHost:'source.railway.internal',sourceDatabase:'kingdoms'};
 assert.deepEqual(applicationCatalogVariables,['DATABASE_URL']);
 const source=buildApplicationCatalog({scope});
 assert.ok(source.length<=64_000&&Buffer.byteLength(source)<=64_000);
 assert.ok(source.includes(applicationCatalogSql),'The visible verifier must include the exact production query.');
 assert.doesNotMatch(source,/data:text|from 'npm:|\bfetch\(|node:child_process/);
 const directory=await mkdtemp(join(tmpdir(),'kingdom-observer-test-'));
 t.after(()=>rm(directory,{recursive:true,force:true}));
 const path=join(directory,'observer.mjs');
 await writeFile(path,source,{mode:0o600});
 const fixtures=`import assert from 'node:assert/strict';
 const steps=[];
 let pooled=false;
 globalThis.Bun={SQL:class {
   constructor(options){
    assert.ok(!pooled);
    pooled=true;
    assert.equal(new URL(options.url).hostname,'source.railway.internal');
    assert.equal(options.max,1);
    assert.match(options.connection.options,/default_transaction_read_only=on/);
   }
   async reserve(){
    let inSnapshot=false;
    return {
     async unsafe(query,params){
      if(query.includes('pg_try_advisory_lock_shared')){
       assert.deepEqual(params,[61824051]);
       return [{expansion:true,migration:true}];
      }
      if(query==='BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'){
       inSnapshot=true;steps.push('begin');return [];
      }
      if(query==='ROLLBACK'){
       inSnapshot=false;steps.push('rollback');return [];
      }
      if(query.includes('pg_advisory_unlock_shared')){
       assert.equal(inSnapshot,false);return [];
      }
      assert.equal(inSnapshot,true);
      if(query.startsWith('SET LOCAL '))return [];
      if(query.includes('session_role'))return [{database:'kingdoms',role:'runtime',session_role:'runtime',explicit_schemas:['public'],read_only:'on',version:180007}];
      assert.equal(query,${JSON.stringify(applicationCatalogSql)});
      steps.push('catalog');return [{digest:'f'.repeat(64)}];
     },
     async close(){assert.deepEqual(steps,['begin','catalog','rollback']);}
    };
   }
   async close(){}
 }};
 await import(process.argv[1]);`;
 const run=(revision,program=fixtures)=>spawnSync(process.execPath,['--input-type=module','--eval',program,pathToFileURL(path).href],
  {encoding:'utf8',timeout:8000,env:{PATH:process.env.PATH,DATABASE_URL:env.DATABASE_URL,REVISION_KIND:'deployment',REVISION_ID:revision}});
 const observed=run(scope.deploymentId);
 assert.equal(observed.status,0);
 assert.equal(observed.stderr,'');
 assert.deepEqual(JSON.parse(observed.stdout),{protocol:'kingdom-live-catalog-observation-v1',...scope,catalogDigest:'f'.repeat(64)});
 const rejected=run(scope.environmentId);
 assert.equal(rejected.status,1);
 assert.equal(rejected.stdout,'');
 assert.equal(rejected.stderr,'KINGDOM_CATALOG_BLOCKED DEPLOYMENT_ID_MISMATCH\n');
});
