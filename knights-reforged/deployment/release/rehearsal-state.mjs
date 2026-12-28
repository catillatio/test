import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createDatabase} from '../../dist/db.js';
import {populationEvidence} from '../../dist/expansion-population.js';
import {assertErasureFence} from '../../dist/privacy/erasure.js';
import {assertGraveyardFence} from '../../dist/privacy/graveyard.js';
import {privateDatabase} from './protocol.mjs';

// Hash only the migration and privacy/population registries. Normal gameplay
// can continue. A changed recovery epoch cannot use an older rehearsal.
export async function readRehearsalEpoch(client){
  const state=(await client.query(`SELECT
   (SELECT system_identifier::text FROM pg_control_system()) AS cluster,
   (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.name) FROM schema_migrations m) AS migrations,
   (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.operation_id) FROM account_erasures e) AS erasures,
   (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.sequence) FROM account_erasure_checkpoints c) AS checkpoints,
   (SELECT jsonb_agg(to_jsonb(g) ORDER BY g.id) FROM graveyard_operations g) AS graveyard,
   (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.character_id) FROM abandoned_kingdoms a) AS abandoned,
   (SELECT jsonb_agg(jsonb_build_array(b.character_id,b.population_key,b.population_version,b.active)
                     ORDER BY b.character_id) FROM development_bots b) AS bot_registry`)).rows[0];
  assert.ok(state.cluster&&state.migrations);
  const population=await populationEvidence(client);
  return createHash('sha256').update(JSON.stringify({state,population})).digest('hex');
}

export async function readRehearsalState(db){
 const client=await db.connect();
 try{
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await client.query("SET LOCAL statement_timeout='5s'; SET LOCAL search_path=public,pg_catalog; SET LOCAL TIME ZONE 'UTC'");
  return await readRehearsalEpoch(client);
 }finally{try{await client.query('ROLLBACK');}finally{client.release();}}
}

export async function readRehearsalCopy(client,name){
 const {rows}=await client.query(`SELECT d.datname AS name,d.oid::text AS oid,pg_get_userbyid(d.datdba) AS owner,
   encode(sha256(convert_to((SELECT system_identifier::text FROM pg_control_system()),'UTF8')),'hex') AS "clusterDigest"
  FROM pg_database d WHERE d.datname=$1 AND NOT d.datistemplate AND d.datallowconn`,[name]);
 assert.equal(rows.length,1,'The exact rehearsal copy is unavailable.');
 return rows[0];
}

export async function lockRehearsalCopy(env,identity){
 const target=privateDatabase(env.KINGDOM_RESTORE_DATABASE_URL);
 assert.notEqual(target.host,privateDatabase(env.DATABASE_URL).host);
 const admin=createDatabase(target.url.href);
 let lock;
 const close=async()=>{try{lock?.release(true);}finally{await admin.end();}};
 try{
  lock=await admin.connect();
  await lock.query("SET statement_timeout='5s'; SET search_path=pg_catalog,pg_temp");
  const {rows}=await lock.query('SELECT pg_try_advisory_lock(61824087) AS acquired');
  assert.equal(rows[0].acquired,true,'Recovery verification is busy.');
  const check=async()=>assert.deepEqual(await readRehearsalCopy(lock,identity.name),identity,'Rehearsal copy identity changed.');
  await check();
  return {check,close};
 }catch(error){await close();throw error;}
}

export async function reconcileRehearsalCopy(db,env){
 await assertErasureFence(db,{required:true,publicKey:env.KINGDOM_ERASURE_VERIFY_KEY,journalUrl:env.KINGDOM_ERASURE_JOURNAL_URL,
  journalToken:env.KINGDOM_ERASURE_JOURNAL_READ_TOKEN,journalScope:env.KINGDOM_ERASURE_SCOPE_DIGEST});
 await assertGraveyardFence(db,{publicKey:env.KINGDOM_GRAVEYARD_VERIFY_KEY});
}
