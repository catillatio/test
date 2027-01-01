import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {sha} from './protocol.mjs';

const stylesheets=/^knights-reforged\/public\/[a-z0-9][a-z0-9-]*\.css$/;
// Keep the migration and read-only pre-deploy assertion import graphs out of
// the routine lane, even when their modules also expose gameplay helpers.
const gameplayModules=new Set(['battle-reward-notes','combat','healing']);
const gameplayScripts=new Set([
 'bounties','experience','interface','land','player-experience','realm','sound','status',
]);
const gameplayViews=new Set([
 'achievements','armory','army','battle','champions','home','land','quests','report','tutorial',
 'partials/achievement-emblem','partials/army-roster','partials/attack-again',
 'partials/battle-equipment','partials/battle-used-items','partials/calling',
 'partials/class-silhouette','partials/equipment-preview','partials/guide-hint',
 'partials/land-review-art','partials/outcome','partials/profile-land',
 'partials/recent-rivals','partials/resources','partials/rivalry',
]);
const gameplayTests=new Set([
 'land-client.test.mjs','land-rules.test.ts','phase49-interface.test.ts',
 'phase491-reports.test.ts','phase51a-interface.test.ts','phase51c-interface.test.ts',
 'phase6-browser.test.mjs','phase6-combat.test.ts','rendering.test.ts',
]);
const ordinaryChange=/^:100644 100644 ([a-f0-9]{40}) ([a-f0-9]{40}) M$/;
const zeroOid='0'.repeat(40);
const canonicalPath=/^[A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.-]*)*$/;
const docs=/^knights-reforged\/docs\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.md$/;

export const reviewedStorageRuntimeSha='371faede6af7f7cacacb89cee50d39ea7006fdf4';
// Freeze the complete raw Git delta for the combined #128 and #129 rollout.
// Both blob IDs, modes, entry order, and the absence of any other path matter.
const reviewedStorageDiff='a972be685f999f66f77a326fcf21b4720968a95e7fe45fc2e38e0f38f82c6d6d';

function applicationChange(raw,baselineSha,candidateSha,classification,changedFiles){
 const digest=createHash('sha256').update(`kingdom-application-change-v1\0${baselineSha}\0${candidateSha}\0`).update(raw).digest('hex');
 return {digest,classification,changedFiles};
}

export function inspectReviewedStorageChange(raw,baselineSha,candidateSha){
 if(!Buffer.isBuffer(raw)||raw.length>64*1024||createHash('sha256').update(raw).digest('hex')!==reviewedStorageDiff)return null;
 return applicationChange(raw,baselineSha,candidateSha,'compatible',10);
}

function moduleName(path,directory,extension){
 const prefix='knights-reforged/'+directory+'/';
 if(path.startsWith(prefix)&&path.endsWith(extension))return path.slice(prefix.length,path.length-extension.length);
}

function classifyPath(path){
 if(stylesheets.test(path))return 'presentation';
 if(gameplayModules.has(moduleName(path,'src','.ts'))||gameplayScripts.has(moduleName(path,'public','.js'))||
    gameplayViews.has(moduleName(path,'views','.ejs')))return 'compatible';
 if(docs.test(path)||gameplayTests.has(moduleName(path,'tests','')))return 'adjunct';
 throw new Error('Changed path requires the full release lane.');
}

// This bounds which changes can be considered for review. It neither evaluates
// write semantics nor proves that both images can read the persisted data.
export function inspectApplicationChange(raw,baselineSha,candidateSha){
 assert.match(baselineSha,sha);
 assert.match(candidateSha,sha);
 assert.notEqual(baselineSha,candidateSha,'Review requires two distinct commit identities.');
 assert.ok(Buffer.isBuffer(raw)&&raw.length>0&&raw.length<=64*1024,'Invalid application change size.');
 const fields=raw.toString('latin1').split('\0');
 assert.equal(fields.pop(),'','Invalid application change framing.');
 assert.ok(fields.length>0&&fields.length%2===0&&fields.length<=128,'Invalid application change count.');
 const paths=new Set();
 const tiers=new Set();
 for(let i=0;i<fields.length;i+=2){
  const entry=ordinaryChange.exec(fields[i]);
  assert.ok(entry&&entry[1]!==entry[2]&&entry[1]!==zeroOid&&entry[2]!==zeroOid,'Only modified regular Git blobs are eligible.');
  const path=fields[i+1];
  assert.ok(path.length<=256&&canonicalPath.test(path)&&!paths.has(path),'Invalid or duplicate changed path.');
  paths.add(path);
  tiers.add(classifyPath(path));
 }
 assert.ok(tiers.has('presentation')||tiers.has('compatible'),'No eligible application changes.');
 return applicationChange(raw,baselineSha,candidateSha,tiers.has('compatible')?'compatible':'presentation',paths.size);
}

// Pin the reviewed capture correction on both sides of the bootstrap.
// No other change to the protected predecessor tree can ride with #133.
export const captureCorrection=Object.freeze({
 'knights-reforged/deployment/release/application-policy.mjs':'82e6ee3829a16c712c37b41302f17865a7bc7276',
 'knights-reforged/deployment/release/image.mjs':'ce5178c1b6c19e929361ce76f8fdf33a26b0d040',
 'knights-reforged/deployment/release/logical-cost.mjs':'4787060ed5df877b94eeb17439b2e127e09efc37',
 'knights-reforged/deployment/release/protocol.mjs':'f5701a8b5be605cbc760eeba949229165e637d9f',
 'knights-reforged/deployment/release/run.mjs':'75ab75deab858f1500a23ead23cb4677927ced38',
 'knights-reforged/deployment/release/wait-recovery-artifact.mjs':'22194803e9df457d43014b827186573e82489668',
 'knights-reforged/deployment/release/worker.mjs':'d4820d6c5e012d398e639c6ed02efd00f914a656',
});
export function checkStoragePredecessor(raw){
 assert.ok(Buffer.isBuffer(raw)&&raw.length<=64*1024);
 const fields=raw.toString('latin1').split('\0'),remaining=new Set(Object.keys(captureCorrection));
 assert.equal(fields.pop(),'');
 for(let i=0;i<fields.length;i+=2){
  const entry=ordinaryChange.exec(fields[i]),path=fields[i+1];
  assert.ok(entry&&entry[1]!==zeroOid&&entry[1]!==entry[2]&&remaining.delete(path)&&captureCorrection[path]===entry[2]);
 }
 assert.equal(remaining.size,0);
}

// A one-time controller upgrade must not also change the running product.
// Keep this exact scope distinct from the ordinary compatible allowlist.
const bootstrapPaths=new Set([
 ...Object.keys(captureCorrection),
 '.github/workflows/production-release.yml',
 ...['migrate.mjs','release/application-authority.mjs','release/application-change.mjs','release/application-policy.mjs','release/application-state.mjs',
  'release/code-rollback.mjs','release/image.mjs','release/run.mjs','release/rollback-proof.mjs','release/store.mjs',
  'release/image-deploy.mjs','release/wait-recovery-artifact.mjs','release/logical-cost.mjs'].map(name=>'knights-reforged/deployment/'+name),
 ...['docs/development/CURRENT.md','docs/release-upload/COMPATIBLE_APPLICATION_RELEASES.md',
  'scripts/ci/test-manifest.json','tests/fixtures/release-controller.mjs','tests/release-application-authority.test.mjs',
  'tests/release-application-change.test.mjs','tests/release-application-state.test.mjs','tests/release-failures.test.mjs','tests/release-image-artifacts.test.mjs',
  'tests/release-artifacts.test.mjs','tests/release-deadlines.test.mjs',
  'tests/fixtures/release-worker.mjs','tests/release-logical-cost.test.mjs','tests/release-worker-substages.test.mjs',
  'tests/release-rollback-guard.test.mjs','tests/release-recovery-policy.test.mjs'].map(name=>'knights-reforged/'+name),
]);
export function inspectBootstrapChange(raw,baselineSha,candidateSha){
 assert.match(baselineSha,sha);assert.match(candidateSha,sha);assert.notEqual(baselineSha,candidateSha);
 assert.ok(Buffer.isBuffer(raw)&&raw.length>0&&raw.length<=64*1024);
 const fields=raw.toString('latin1').split('\0');
 assert.equal(fields.pop(),'');assert.ok(fields.length>0&&fields.length%2===0&&fields.length<=2*bootstrapPaths.size);
 const paths=new Set();
 for(let i=0;i<fields.length;i+=2){
  const [,oldMode,newMode,oldOid,newOid,kind]=/^:([0-9]{6}) ([0-9]{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) ([AM])$/.exec(fields[i])??[];
  const path=fields[i+1];
  if(Object.hasOwn(captureCorrection,path))assert.equal(newOid,captureCorrection[path],'Unreviewed capture change.');
  assert.ok(bootstrapPaths.has(path)&&!paths.has(path),'The bootstrap may change only reviewed release machinery.');
  assert.ok(newMode==='100644'&&newOid!==zeroOid&&oldOid!==newOid&&
    (kind==='M'&&oldMode==='100644'&&oldOid!==zeroOid||kind==='A'&&oldMode==='000000'&&oldOid===zeroOid));
  paths.add(path);
 }
 assert.ok(Object.keys(captureCorrection).every(path=>paths.has(path)),'Incomplete capture correction.');
 assert.ok(paths.has('.github/workflows/production-release.yml'),'The bootstrap requires the protected controller change.');
 const digest=createHash('sha256').update(`kingdom-bootstrap-change-v1\0${baselineSha}\0${candidateSha}\0`).update(raw).digest('hex');
 return {digest,classification:'bootstrap',changedFiles:paths.size};
}
