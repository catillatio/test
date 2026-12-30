// Runs compiled migrations; no tsx/devDependencies are needed in the image.
import { loadConfig } from '../dist/config.js';
import { createDatabase } from '../dist/db.js';
import { migrate } from '../dist/migrate.js';
import { validateDeploymentEnvironment } from './environment.mjs';
import assert from 'node:assert/strict';

if(process.env.KINGDOM_RELEASE_WORKER)throw new Error('A private verification job cannot migrate the source database.');
validateDeploymentEnvironment();
// A signed, current, exact-candidate approval precedes every production pool.
// It can be minted only by the owner-approved release job after checking
// independent recovery evidence. No SSH or public DB access.
// An OCI image's static identity cannot be downgraded by omitting a variable.
// Source images retain their existing opt-in behavior inside this guard.
const {requireReleaseProof}=await import('./release/proof.mjs');
const approval=await requireReleaseProof();
const config=loadConfig(); // Validate private Railway target before connecting.
if(approval?.application){
  const {assertApplicationState}=await import('./release/application-state.mjs');
  const {applicationBootstrapProfile,isCompatibleApplication,gabeRecoveryProfile}=await import('./release/application-policy.mjs');
  const db=createDatabase(config.databaseUrl);
  const bounded=approval.application.profile===gabeRecoveryProfile||isCompatibleApplication(approval.application.profile);
  const safetyTimer=bounded?setTimeout(()=>{
    console.error('The bounded read-only application pre-deploy check timed out.');process.exit(1);
  },45_000):undefined;
  try{
    await assertApplicationState(db,process.env,{schemaDigest:approval.application.schemaDigest,sourceState:approval.application.recovery.sourceState,
      requireNoActiveRecovery:approval.application.profile===applicationBootstrapProfile});
    assert.ok(Date.now()<Date.parse(approval.expiresAt),'The application-only approval expired during inspection.');
    console.log('Read-only application release checks passed.');
  }catch{throw new Error('Application-only database admission failed.');}
  finally{try{await db.end();}finally{clearTimeout(safetyTimer);}}
}else await applyMigrations();

async function applyMigrations(){
 let recoveryLock,db,safetyTimer;
 try {
  const rehearsal=approval?.rehearsal;
  let readRehearsalState;
  if(rehearsal){
    const {releaseBudget}=await import('./release/protocol.mjs');
    const state=await import('./release/rehearsal-state.mjs');
    const remaining=Math.min(releaseBudget.checkerMaxMs,Date.parse(approval.expiresAt)-Date.now());
    assert.ok(remaining>0,'The rehearsal proof is stale.');
    safetyTimer=setTimeout(()=>{console.error('Rehearsal pre-deploy evidence timed out before live migrations.');process.exit(1);},remaining);
    recoveryLock=await state.lockRehearsalCopy(process.env,rehearsal.copyIdentity);
    readRehearsalState=state.readRehearsalState;
  }
  // Verify the independent copy before opening the live pool.
  if(process.env.KINGDOM_RESTORE_TEST_DATABASE){
    const {upgradeReport}=await import('./check-upgrade.mjs');
    if(approval)assert.equal(upgradeReport.sha256,approval.preservationSha256,'Restored-copy data changed after the approved backup rehearsal. No production migration was authorized.');
  }
  if(rehearsal){
    const {privateDatabase}=await import('./release/protocol.mjs');
    const {reconcileRehearsalCopy}=await import('./release/rehearsal-state.mjs');
    const {url}=privateDatabase(process.env.KINGDOM_RESTORE_DATABASE_URL);
    url.pathname='/'+rehearsal.copyIdentity.name;
    const copy=createDatabase(url.href);
    try{await reconcileRehearsalCopy(copy,process.env);}finally{await copy.end();}
    await recoveryLock.check();
    assert.ok(Date.now()<Date.parse(approval.expiresAt),'The rehearsal proof expired before live database access.');
  }
  db=createDatabase(config.databaseUrl);
  if(rehearsal){
    assert.equal(await readRehearsalState(db),rehearsal.sourceState,'Live recovery epoch changed after rehearsal.');
    assert.ok(Date.now()<Date.parse(approval.expiresAt),'The rehearsal proof expired before live migrations.');
    clearTimeout(safetyTimer);
  }
  if(config.privateAlpha&&!process.env.KINGDOM_RESTORE_TEST_DATABASE){
    const exists=(await db.query("SELECT to_regclass('schema_migrations') AS installed")).rows[0].installed;
    if(exists){const versions=(await db.query('SELECT name FROM schema_migrations')).rows.map(row=>row.name);
      if(versions.includes('015_private_alpha_initialization.sql')&&!versions.includes('018_gameplay_refinement.sql'))throw new Error('First live Phase 4.5 upgrade requires a verified restored backup. Set KINGDOM_RESTORE_TEST_DATABASE to the separately restored *_restore_test database. No migration was applied.');
      if(versions.includes('019_champions_and_rivalries.sql')&&!versions.includes('020_game_feel.sql'))throw new Error('First live Phase 4.7 upgrade requires a verified restored backup. Set KINGDOM_RESTORE_TEST_DATABASE to the separately restored *_restore_test database. No migration was applied.');
      if(versions.includes('018_gameplay_refinement.sql')&&!versions.includes('019_champions_and_rivalries.sql'))throw new Error('First live Phase 4.6 upgrade requires a verified restored backup. Set KINGDOM_RESTORE_TEST_DATABASE to the separately restored *_restore_test database. No migration was applied.');
    }
  }
  await migrate(db);
  console.log('Database migrations and the provisional ruleset are installed.');
 } finally {
  clearTimeout(safetyTimer);
  try{await db?.end();}finally{await recoveryLock?.close();}
 }
}
