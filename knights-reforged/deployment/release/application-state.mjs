import assert from 'node:assert/strict';
import {readdir} from 'node:fs/promises';
import {alpha} from '../../dist/alpha-rules.js';
import {loadConfig} from '../../dist/config.js';
import {assertPrivateAlphaInitialized} from '../../dist/development.js';
import {assertInstalledRulesets} from '../../dist/migrate.js';
import {assertErasureFenceSnapshot,assertReviewedSchema} from '../../dist/privacy/erasure.js';
import {assertGraveyardReceipts} from '../../dist/privacy/graveyard.js';
import {realmPolicy} from '../../dist/realm-policy.js';
import {digest} from './protocol.mjs';
import {readApplicationFingerprint,withApplicationSnapshot} from './application-catalog.mjs';
import {readRehearsalEpoch} from './rehearsal-state.mjs';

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
 return withApplicationSnapshot(db,config,async sql=>{
  await assertInstalledMigrations(sql);
  const schemaDigest=await readApplicationFingerprint(sql,config,env,realmPolicy);
  if(expected)assert.equal(schemaDigest,expected.schemaDigest,'Live schema, privileges or runtime policy drifted.');
  await assertReviewedSchema(sql);
  await assertInstalledRulesets(sql);
  await assertMilestones(sql);
  if(expected?.requireNoActiveRecovery){
   const {rows:[row]}=await sql.query(`SELECT EXISTS(SELECT 1 FROM public.sessions
    WHERE csrf_token LIKE 'password-recovery:%' AND expires_at>clock_timestamp()) AS pending`);
   assert.equal(row.pending,false,'Let outstanding password recovery expire or revoke it before bootstrap.');
  }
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
 });
}

export function readApplicationState(db,env=process.env){
 return inspect(db,env);
}

export function assertApplicationState(db,env,expected){
 assert.match(expected?.schemaDigest??'',digest);
 assert.match(expected?.sourceState??'',digest);
 return inspect(db,env,expected);
}
