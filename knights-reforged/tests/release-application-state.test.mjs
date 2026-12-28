import test from 'node:test';
import assert from 'node:assert/strict';
import {readdir} from 'node:fs/promises';
import {registerHooks} from 'node:module';

const inspector=new URL('../deployment/release/application-state.mjs',import.meta.url);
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
 if(context.parentURL===inspector.href&&substitute)return {url:'data:text/javascript,'+encodeURIComponent(substitute),shortCircuit:true};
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
   if(query==='SELECT realm')return {rows:[{expanded:false,...overrides.realm}]};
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
