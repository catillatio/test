import assert from 'node:assert/strict';
import {readdir,readFile} from 'node:fs/promises';
import {alpha} from '../../dist/alpha-rules.js';
import {loadConfig} from '../../dist/config.js';
import {createDatabase} from '../../dist/db.js';
import {assertPrivateAlphaInitialized} from '../../dist/development.js';
import {assertInstalledRulesets} from '../../dist/migrate.js';
import {assertErasureFence,assertReviewedSchema} from '../../dist/privacy/erasure.js';
import {assertGraveyardReceipts} from '../../dist/privacy/graveyard.js';
import {realmPolicy} from '../../dist/realm-policy.js';
import {validateDeploymentEnvironment} from '../environment.mjs';
import {readApplicationFingerprint,withApplicationSnapshot} from './application-catalog.mjs';
import {candidateDigest} from './candidate.mjs';
import {readRehearsalEpoch} from './rehearsal-state.mjs';
import {verifyRollbackProof} from './rollback-proof.mjs';

// The historical erasure verifier opens its own transaction. Every checkout
// for that verifier starts read-only, including its standalone queries.
export function rollbackReadOnlyDatabase(db){
 const connect=async()=>{
  const sql=await db.connect();
  try{
   await sql.query("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY");
   const {rows:[identity]}=await sql.query("SELECT current_setting('transaction_read_only') AS read_only");
   assert.equal(identity?.read_only,'on');
   return sql;
  }catch(error){sql.release(true);throw error;}
 };
 return {connect,async query(text,values){
  const sql=await connect();
  try{return await sql.query(text,values);}finally{sql.release();}
 }};
}

async function checkInstalledState(sql,config){
 const expected=(await readdir('/app/migrations')).filter(name=>name.endsWith('.sql')).sort();
 assert.ok(expected.length>0);
 const {rows}=await sql.query('SELECT name FROM public.schema_migrations');
 assert.deepEqual(rows.map(row=>row.name).sort(),expected,'Installed migrations differ from the rollback image.');
 await assertReviewedSchema(sql);
 await assertInstalledRulesets(sql);
 if(config.privateAlpha)await assertPrivateAlphaInitialized(sql);
 for(const milestone of alpha.progression.milestones??[]){
  const {rows:[row]}=await sql.query(`SELECT EXISTS(SELECT 1 FROM public.characters c
   WHERE c.account_id IS NOT NULL AND c.attained_level >= $1
   AND NOT EXISTS(SELECT 1 FROM public.progression_awards a WHERE a.character_id=c.id AND a.award_id=$2)) AS missing`,
   [milestone.level,milestone.id]);
  assert.equal(row.missing,false,'The realm still needs milestone reconciliation.');
 }
}

export async function assertNoActiveRecovery(sql){
 const {rows:[row]}=await sql.query(`SELECT EXISTS(SELECT 1 FROM public.sessions
  WHERE csrf_token LIKE 'password-recovery:%' AND expires_at>clock_timestamp()) AS pending`);
 assert.equal(row.pending,false,'Revoke or let outstanding password recovery expire before rollback.');
}

export async function runRollbackGuard(guardDigest,env=process.env){
 assert.equal(process.platform,'linux');assert.equal(process.arch,'x64');
 validateDeploymentEnvironment(env);
 const imageIdentity=JSON.parse(await readFile('/app/deployment/image-identity.json','utf8'));
 const proof=verifyRollbackProof(env.KINGDOM_RELEASE_BACKUP_PROOF,env,{imageIdentity,candidateDigest:await candidateDigest(),guardDigest});
 const config=loadConfig(env);
 const db=createDatabase(config.databaseUrl);
 const timer=setTimeout(()=>{console.error('Code rollback admission timed out.');process.exit(1);},Date.parse(proof.expiresAt)-Date.now());
 try{
  const erasureRequired=env.KINGDOM_ERASURE_RECONCILIATION_REQUIRED==='1';
  if(erasureRequired)assert.ok(env.KINGDOM_ERASURE_JOURNAL_URL,'The independent erasure journal reader is required.');
  await assertErasureFence(rollbackReadOnlyDatabase(db),{required:erasureRequired,publicKey:env.KINGDOM_ERASURE_VERIFY_KEY,
   journalUrl:env.KINGDOM_ERASURE_JOURNAL_URL,journalToken:env.KINGDOM_ERASURE_JOURNAL_READ_TOKEN,journalScope:env.KINGDOM_ERASURE_SCOPE_DIGEST});
  await withApplicationSnapshot(db,config,async sql=>{
   assert.equal(await readApplicationFingerprint(sql,config,env,realmPolicy),proof.schemaDigest,'Live catalog or runtime policy drifted.');
   await checkInstalledState(sql,config);
   const {rows:[world]}=await sql.query(`SELECT EXISTS(SELECT 1 FROM public.abandoned_kingdoms) OR
    EXISTS(SELECT 1 FROM public.graveyard_operations) AS populated`);
   if(world.populated){
    assert.ok(env.KINGDOM_GRAVEYARD_VERIFY_KEY,'Independent population verification key required.');
    await assertGraveyardReceipts(sql,env.KINGDOM_GRAVEYARD_VERIFY_KEY);
   }
   assert.equal(await readRehearsalEpoch(sql),proof.sourceState,'The verified recovery epoch changed.');
   await assertNoActiveRecovery(sql);
  });
  assert.ok(Date.now()<Date.parse(proof.expiresAt),'Rollback authorization expired during inspection.');
  console.log('Read-only code rollback checks passed.');
 }finally{try{await db.end();}finally{clearTimeout(timer);}}
}
