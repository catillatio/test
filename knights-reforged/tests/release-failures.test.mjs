import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {inspectApplicationChange} from '../deployment/release/application-change.mjs';
import {compatibleApplicationProfile,riskBasedApplicationProfile} from '../deployment/release/application-policy.mjs';
import {imageRepository} from '../deployment/release/image-policy.mjs';

const ids=Array.from({length:6},(_,i)=>String(i+1).repeat(8)+'-'+String(i+1).repeat(4)+'-4'+String(i+1).repeat(3)+'-8'+String(i+1).repeat(3)+'-'+String(i+1).repeat(12));
const keys=generateKeyPairSync('ed25519');
const folder=mkdtempSync(join(tmpdir(),'release-failures-'));after(()=>rmSync(folder,{recursive:true,force:true}));
const controller=new URL('../deployment/release/run.mjs',import.meta.url),preload=fileURLToPath(new URL('./fixtures/release-controller.mjs',import.meta.url));
const env={PATH:process.env.PATH,GITHUB_REF:'refs/heads/release/production',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_SHA:'a'.repeat(40),GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'1',
 KINGDOM_RELEASE_ENABLED:'true',KINGDOM_RAILWAY_AUTODEPLOY_DISABLED:'true',KINGDOM_RELEASE_TRANSPORT:'private-job-v2',
 RAILWAY_PROJECT_ID:ids[0],RAILWAY_ENVIRONMENT_ID:ids[1],RAILWAY_GAME_SERVICE_ID:ids[2],RAILWAY_PG_SERVICE_ID:ids[3],RAILWAY_RELEASE_WORKER_SERVICE_ID:ids[4],RAILWAY_VERIFY_PG_SERVICE_ID:ids[5],
 KINGDOM_DATABASE_HOST:'game-db.railway.internal',KINGDOM_DATABASE_NAME:'railway',KINGDOM_RESTORE_DATABASE_HOST:'verify-db.railway.internal',KINGDOM_PRODUCTION_ORIGIN:'https://realm.fixture.invalid',
 RAILWAY_TOKEN:'synthetic-project-token-not-a-credential',KINGDOM_BACKUP_RECIPIENT:'age1'+'a'.repeat(58),
 KINGDOM_RELEASE_SIGNING_KEY:keys.privateKey.export({type:'pkcs8',format:'pem'}),KINGDOM_RELEASE_VERIFY_KEY:keys.publicKey.export({type:'spki',format:'pem'}),
 GITHUB_WORKSPACE:fileURLToPath(new URL('../../',import.meta.url)),RUNNER_TEMP:folder,KINGDOM_BACKUP_KEY_VERIFIED:'true',KINGDOM_RECOVERY_ARTIFACT_ID:'123456'};
const generic='Release safety check failed. Production promotion stopped; provider output and credentials are not logged.\n';
const queued='Private verification job queued through the authenticated Railway deployment API.\n';
const ready=queued+'PRIVATE_WORKER_COMPLETION: COMPLETED\n';
const complete='Encrypted recovery independently exported and verified; isolated restored-copy migration/replay passed.\n';
let number=0;
function run(mode,command='prepare',overrides={}){
 const trace=join(folder,'trace-'+number++),forbidden=trace+'-forbidden';writeFileSync(trace,'');
 const result=spawnSync(process.execPath,['--import',preload,fileURLToPath(controller),command],{
  env:{...env,FIXTURE_MODE:mode,FIXTURE_IDS:JSON.stringify(ids),FIXTURE_CONTROLLER_URL:controller.href,FIXTURE_TRACE:trace,FIXTURE_FORBIDDEN:forbidden,...overrides},
  encoding:'utf8',timeout:15000
 });
 assert.equal(existsSync(forbidden),false,'No unmocked network, subprocess, or additional provider operation is allowed.');
 const diagnostics=result.stdout.split('\n').filter(line=>line.startsWith('RELEASE_UPLOAD: ')).map(line=>JSON.parse(line.slice('RELEASE_UPLOAD: '.length)));
 for(const event of diagnostics){
  assert.ok(['GAME','WORKER'].includes(event.component));assert.ok(['START','CLI_COMPLETED','FAILED'].includes(event.event));
  assert.doesNotMatch(JSON.stringify(event),/synthetic-private|https:|fixture@|signature|[a-f0-9]{32}/);
 }
 const traceLines=readFileSync(trace,'utf8').trim().split('\n').filter(Boolean),uploads=traceLines.filter(t=>t==='upload'||t==='game_upload').length;
 assert.equal(diagnostics.length,uploads*2,'Every upload has exactly one safe start and completion/failure diagnostic.');
 return {...result,stdout:result.stdout.split('\n').filter(line=>!line.startsWith('RELEASE_UPLOAD: ')).join('\n'),diagnostics,trace:traceLines};
}
const uploaded=['stage','bundle','upload'],identified=[...uploaded,'metadata','cleanup'],completed=[...identified,'worker_completion'];
for(const [mode,category,trace,stdout]of[
 ['stage_failure','WORKER_VARIABLE_STAGING',['stage','store_close'],''],
 ['upload_failure','WORKER_UPLOAD',[...uploaded,'cleanup','store_close'],''],
 ['invalid_json','DEPLOYMENT_IDENTITY',[...uploaded,'cleanup','store_close'],''],
 ['missing_id','DEPLOYMENT_IDENTITY',[...uploaded,'cleanup','store_close'],''],
 ['metadata_failure','DEPLOYMENT_IDENTITY',[...identified,'store_close'],''],
 ['report_failure','BACKUP_RESTORE_VERIFICATION',[...completed,'report','store_close'],ready],
 ['restore_failure','BACKUP_RESTORE_VERIFICATION',[...completed,'report','store_close'],ready],
 ['report_identity','DEPLOYMENT_IDENTITY',[...completed,'report','store_close'],ready],
 ['download_failure','BACKUP_RESTORE_VERIFICATION',[...completed,'report','download','store_close'],ready],
 ['manifest_failure','BACKUP_RESTORE_VERIFICATION',[...completed,'report','download','manifest','store_close'],ready],
 ['bundle_failure','RELEASE_SAFETY',['stage','bundle','cleanup','store_close'],''],
 ['controller_dump_window_elapsed','BACKUP_RESTORE_VERIFICATION',['stage','bundle','cleanup','store_close'],'']
])test('controller stops and reports only the fixed failure category: '+mode,()=>{
 const result=run(mode);assert.equal(result.status,1);assert.equal(result.stderr,category+': FAIL\n'+generic);assert.equal(result.stdout,stdout);assert.deepEqual(result.trace,trace);
});

test('successful prepare waits for the exact worker and preserves recovery evidence ordering',()=>{
 const result=run('success');assert.equal(result.status,0);assert.equal(result.stderr,'');assert.equal(result.stdout,ready+complete);
 assert.deepEqual(result.trace,[...completed,'report','download','manifest','store_close']);
});

test('precondition errors cannot spoof a category or leak exception details before any provider operation',()=>{
 for(const changed of [{GITHUB_REF:'refs/heads/main'},{KINGDOM_RELEASE_SIGNING_KEY:'WORKER_UPLOAD: FAIL synthetic-private-key-that-must-not-be-printed'}]){
  const result=run('success','prepare',changed);assert.equal(result.status,1);assert.equal(result.stderr,'RELEASE_SAFETY: FAIL\n'+generic);assert.equal(result.stdout,'');assert.deepEqual(result.trace,[]);
 }
});

for(const [mode,category,trace]of[
 ['retained_missing','RECOVERY_PROOF_PREPARATION',['read_retained','store_close']],
 ['retained_wrong_commit','RECOVERY_PROOF_PREPARATION',['read_retained','store_close']],
 ['retained_wrong_candidate','RECOVERY_PROOF_PREPARATION',['read_retained','store_close']],
 ['retained_failed_restore','RECOVERY_PROOF_PREPARATION',['read_retained','store_close']],
 ['retained_corrupt','RECOVERY_PROOF_PREPARATION',['read_retained','digest','store_close']],
 ['proof_failure','RECOVERY_PROOF_PREPARATION',['read_retained','digest','proof','store_close']],
 ['proof_spoof','RECOVERY_PROOF_PREPARATION',['read_retained','digest','proof','store_close']],
 ['game_stage','GAME_VARIABLE_STAGING',['read_retained','digest','proof','game_stage','store_close']],
 ['game_upload','GAME_UPLOAD',['read_retained','digest','proof','game_stage','game_upload','store_close']],
 ['game_invalid_json','GAME_DEPLOYMENT_IDENTITY',['read_retained','digest','proof','game_stage','game_upload','store_close']],
 ['game_missing_id','GAME_DEPLOYMENT_IDENTITY',['read_retained','digest','proof','game_stage','game_upload','store_close']],
 ['game_metadata_failure','GAME_DEPLOYMENT_IDENTITY',['read_retained','digest','proof','game_stage','game_upload','metadata','store_close']],
 ['game_identity','GAME_DEPLOYMENT_IDENTITY',['read_retained','digest','proof','game_stage','game_upload','metadata','store_close']]
])test('promotion preserves backup gates and does not mislabel game operations: '+mode,()=>{
 const result=run(mode,'promote');assert.equal(result.status,1);assert.equal(result.stderr,category+': FAIL\n'+generic);assert.equal(result.stdout,'');assert.deepEqual(result.trace,trace);
});

test('promotion owner attestation and artifact ID remain mandatory before signing or provider operations',()=>{
 for(const changed of [{KINGDOM_BACKUP_KEY_VERIFIED:undefined},{KINGDOM_BACKUP_KEY_VERIFIED:'false'},
  {KINGDOM_RECOVERY_ARTIFACT_ID:undefined},{KINGDOM_RECOVERY_ARTIFACT_ID:'0'},{KINGDOM_RECOVERY_ARTIFACT_ID:'invalid'}]){
  const result=run('success','promote',changed);assert.equal(result.status,1);
  assert.equal(result.stderr,'RECOVERY_PROOF_PREPARATION: FAIL\n'+generic);assert.equal(result.stdout,'');
  assert.deepEqual(result.trace,['store_close']);
 }
});
const imageEnv={KINGDOM_GAME_TRANSPORT:'oci-image-v1',KINGDOM_GAME_IMAGE_ENABLED:'true',KINGDOM_IMAGE_EXCLUSIVE_WINDOW:'true',KINGDOM_IMAGE_ARTIFACT_ID:'102',KINGDOM_IMAGE_RUN_ID:'101',KINGDOM_IMAGE_MANIFEST_DIGEST:'sha256:'+'b'.repeat(64)};
for(const mode of ['image_candidate_missing','image_target_missing','image_target_stale'])test('image preconditions fail before any backup, proof or provider write: '+mode,()=>{
 const r=run(mode,'prepare',imageEnv);assert.equal(r.status,1);assert.equal(r.stderr,'IMAGE_CANDIDATE_VERIFICATION: FAIL\n'+generic);
 assert.ok(!r.trace.some(x=>['stage','upload','proof','download','image_deploy'].includes(x)));
});
for(const [mode,category]of [['image_registry_failed','IMAGE_CANDIDATE_VERIFICATION'],['image_backup_failed','RECOVERY_PROOF_PREPARATION'],['image_provider_failure','GAME_IMAGE_DEPLOYMENT']])test('image promotion preserves independent recovery and never falls back to CLI upload: '+mode,()=>{
 const r=run(mode,'promote',imageEnv);assert.equal(r.status,1);assert.equal(r.stderr,category+': FAIL\n'+generic);
 assert.ok(!r.trace.includes('game_upload')&&!r.trace.includes('game_stage'));assert.ok(r.trace.filter(x=>x==='image_deploy').length<=1);
 if(mode==='image_backup_failed')assert.ok(!r.trace.includes('proof')&&!r.trace.includes('image_deploy'));
});
test('complete controller image path signs v3 only after retained recovery, then verifies exact health and realm',()=>{
 const r=run('image_success','promote',imageEnv);assert.equal(r.status,0,r.stderr);assert.equal(r.stderr,'');
 assert.ok(r.trace.indexOf('digest')<r.trace.indexOf('proof'));assert.ok(r.trace.indexOf('proof')<r.trace.indexOf('image_deploy'));
 assert.ok(r.trace.indexOf('image_deploy')<r.trace.indexOf('game_health'));assert.ok(r.trace.indexOf('game_health')<r.trace.indexOf('image_identity'));
 assert.ok(r.trace.includes('worker_completion')&&r.trace.includes('game_login'));assert.equal(r.trace.filter(x=>x==='image_deploy').length,1);
 assert.ok(!r.trace.includes('game_upload')&&!r.trace.includes('game_stage'));assert.doesNotMatch(r.stdout,/synthetic-private|signature=|private\.invalid/);
});

function routineEnvironment(){
 const baselineSha='f'.repeat(40),baselineImage=imageRepository+'@sha256:'+'1'.repeat(64),baselineDeploymentId='99999999-9999-4999-8999-999999999999';
 const raw=Buffer.from(`:100644 100644 ${'1'.repeat(40)} ${'2'.repeat(40)} M\0knights-reforged/src/healing.ts\0`);
 const change=inspectApplicationChange(raw,baselineSha,env.GITHUB_SHA),schemaDigest='3'.repeat(64);
 const review='KR_COMPATIBLE_RELEASE_V1\n'+JSON.stringify({baselineSha,baselineImage,baselineDeploymentId,candidateSha:env.GITHUB_SHA,
  candidateManifestDigest:imageEnv.KINGDOM_IMAGE_MANIFEST_DIGEST,changeDigest:change.digest,classification:change.classification,schemaDigest,
  testReportSha256:'6'.repeat(64),results:{databaseContract:'unchanged',requests:'passed',rollback:'passed',bidirectionalPersistence:'passed',overlap:'passed'}});
 return {...imageEnv,GITHUB_REPOSITORY:'catillatio/test',GITHUB_ACTOR:'owner',GITHUB_TRIGGERING_ACTOR:'owner',GH_TOKEN:'synthetic-read-token',
  KINGDOM_IMAGE_OPERATION:'image-release',KINGDOM_IMAGE_PROMOTE:'true',KINGDOM_RELEASE_OWNER:'owner',KINGDOM_COMPATIBLE_RELEASE_ENABLED:'true',
  KINGDOM_IMAGE_REGISTRY_READ_TOKEN:'synthetic-registry-token',KINGDOM_BACKUP_KEY_VERIFIED:undefined,KINGDOM_RECOVERY_ARTIFACT_ID:undefined,
  FIXTURE_APPLICATION_DIFF:raw.toString('base64'),FIXTURE_APPLICATION_REVIEW:review,
  KINGDOM_APPLICATION_ONLY:JSON.stringify({profile:compatibleApplicationProfile,baselineSha,baselineImage,baselineDeploymentId,schemaDigest,
   changeDigest:change.digest,compatibilityDigest:createHash('sha256').update(review).digest('hex'),reviewCommentId:'301',
   receiptRunId:'302',receiptArtifactId:'304',snapshotId:ids[0],volumeId:ids[1],volumeInstanceId:ids[2]})};
}

test('routine controller signs the exact application proof and reauthenticates recovery and review before launch',()=>{
 const result=run('image_routine_success','application',routineEnvironment());
 assert.equal(result.status,0,result.stderr);
 assert.equal(result.stderr,'');
 assert.deepEqual(result.trace,[
  'read_image_candidate','read_image_target','registry_visibility','registry_manifest','image_preflight',
  'baseline_image_identity','baseline_health','application_ancestry','application_diff','compatibility_review','rollback_artifact',
  'image_authenticate','protected_head','recovery_evidence','scheduled_snapshot','proof','image_deploy',
  'protected_head','scheduled_snapshot','compatibility_review','recovery_evidence','image_staged',
  'protected_head','scheduled_snapshot','compatibility_review','recovery_evidence','image_launched',
  'game_status','game_health','image_identity','game_login','manifest',
 ]);
 assert.doesNotMatch(result.stdout,/synthetic-|signature=|private\.invalid/);
});

test('routine controller cannot launch or start recovery work if evidence changes',()=>{
 for(const mode of ['image_routine_recovery_drift','image_routine_review_drift']){
  const result=run(mode,'application',routineEnvironment());
  assert.equal(result.status,1,result.stderr);
  assert.equal(result.stderr,'GAME_IMAGE_DEPLOYMENT: FAIL\n'+generic);
  assert.equal(result.trace.includes('image_staged'),mode==='image_routine_review_drift');
  assert.ok(result.trace.includes('proof')&&result.trace.includes('scheduled_snapshot'));
  assert.ok(!result.trace.some(event=>['image_launched','game_login','stage','bundle','download','store_close'].includes(event)));
 }
});


test('v2 promotion reuses a detached logical point without backup I/O and fails closed on epoch mismatch',()=>{
 const inputs=routineEnvironment();
 const selection=JSON.parse(inputs.KINGDOM_APPLICATION_ONLY);
 delete selection.snapshotId;delete selection.volumeId;delete selection.volumeInstanceId;
 selection.profile=riskBasedApplicationProfile;
 selection.point={runId:'309',receiptArtifactId:'311',receiptArtifactDigest:'sha256:'+'7'.repeat(64)};
 const values={...inputs,KINGDOM_APPLICATION_ONLY:JSON.stringify(selection),KINGDOM_BACKUP_KEY_VERIFIED:'true',
  KINGDOM_RELEASE_BOOTSTRAP_SHA:'a'.repeat(40)};
 const accepted=run('image_routine_logical_success','application',values);
 assert.equal(accepted.status,0,accepted.stderr);
 assert.ok(accepted.trace.includes('image_launched'));
 assert.equal(accepted.trace.filter(event=>event==='logical_point').length,3);
 assert.ok(!accepted.trace.some(event=>['scheduled_snapshot','worker_completion','stage','bundle','upload','download','store_close'].includes(event)));
 const rejected=run('image_routine_logical_drift','application',values);
 assert.equal(rejected.status,1,rejected.stderr);
 assert.ok(rejected.trace.includes('logical_point'));
 assert.ok(!rejected.trace.some(event=>['proof','image_deploy','image_staged','worker_completion','upload'].includes(event)));
});


test('a delayed S3 report returning 403 then 200 still requires real controller validation, export and retention',()=>{
 const result=run('report_readiness');assert.equal(result.status,0);assert.equal(result.stderr,'');
 assert.equal(result.stdout,ready+'PRIVATE_REPORT_READ: HTTP_403\nPRIVATE_REPORT_READ: JSON_RECEIVED\n'+complete);
 assert.deepEqual(result.trace,[...completed,'report','report_get_403','report_get_200','download','manifest','store_close']);
});

test('persistent report denial emits fixed HTTP/deadline diagnostics and cannot reach recovery export or promotion',()=>{
 const result=run('report_denied');assert.equal(result.status,1);
 assert.equal(result.stderr,'BACKUP_RESTORE_VERIFICATION: FAIL\n'+generic);
 assert.equal(result.stdout,ready+'PRIVATE_REPORT_READ: HTTP_403\nPRIVATE_REPORT_READ: DEADLINE\n');
 assert.deepEqual(result.trace,[...completed,'report','report_get_403','store_close']);
});


test('an unexpected HTTP 400 emits its exact fixed category and cannot reach export or promotion',()=>{
 const result=run('report_bad_status');assert.equal(result.status,1);
 assert.equal(result.stderr,'BACKUP_RESTORE_VERIFICATION: FAIL\n'+generic);
 assert.equal(result.stdout,ready+'PRIVATE_REPORT_READ: HTTP_400\nPRIVATE_REPORT_READ: HTTP_REJECTED\n');
 assert.deepEqual(result.trace,[...completed,'report','report_get_400','store_close']);
});


for(const [mode,code]of[['worker_failed','TERMINATED'],['worker_api_failure','API_REJECTED'],['worker_wrong_service','IDENTITY_REJECTED']])test('worker completion gate stops before any report or backup GET: '+mode,()=>{
 const result=run(mode);assert.equal(result.status,1);assert.equal(result.stderr,'BACKUP_RESTORE_VERIFICATION: FAIL\n'+generic);
 assert.equal(result.stdout,queued+'PRIVATE_WORKER_COMPLETION: '+code+'\n');
 assert.deepEqual(result.trace,[...completed,'store_close']);
});

test('the controller waits for the exact running worker to exit before its first report GET',()=>{
 const result=run('worker_delayed');assert.equal(result.status,0);assert.equal(result.stderr,'');
 assert.equal(result.stdout,queued+'PRIVATE_WORKER_COMPLETION: WAITING\nPRIVATE_WORKER_COMPLETION: COMPLETED\n'+complete);
 assert.deepEqual(result.trace,[...identified,'worker_running','worker_completion','report','download','manifest','store_close']);
});

test('HTTP 408 after verified worker completion still fails immediately without downloading recovery',()=>{
 const result=run('report_timeout_status');assert.equal(result.status,1);assert.equal(result.stderr,'BACKUP_RESTORE_VERIFICATION: FAIL\n'+generic);
 assert.equal(result.stdout,ready+'PRIVATE_REPORT_READ: HTTP_408\nPRIVATE_REPORT_READ: HTTP_REJECTED\n');
 assert.deepEqual(result.trace,[...completed,'report','report_get_408','store_close']);
});

test('first-transition credential handoff stays after independent recovery/proof and before exact image deployment',()=>{
 const r=run('image_success','promote',{...imageEnv,KINGDOM_IMAGE_OPERATION:'image-release',KINGDOM_IMAGE_PROMOTE:'true',KINGDOM_IMAGE_INSTALL_REGISTRY_CREDENTIALS:'true',KINGDOM_IMAGE_REGISTRY_READ_TOKEN:'synthetic-handoff-only'});
 assert.equal(r.status,0,r.stderr);assert.equal(r.stderr,'');assert.ok(r.trace.indexOf('image_authenticate')<r.trace.indexOf('proof'));assert.ok(r.trace.indexOf('digest')<r.trace.indexOf('proof'));assert.ok(r.trace.indexOf('proof')<r.trace.indexOf('image_deploy'));
 assert.ok(!r.stdout.includes('synthetic-handoff-only'));assert.ok(!r.trace.includes('game_stage')&&!r.trace.includes('game_upload'));
});

test('pre-backup credential setup binding rejects a changed mode without touching provider or proof',()=>{
 const r=run('image_setup_mismatch','prepare',imageEnv);assert.equal(r.status,1);assert.match(r.stderr,/IMAGE_CANDIDATE_VERIFICATION: FAIL/);assert.ok(!r.trace.some(x=>['stage','proof','image_deploy','upload'].includes(x)));
});

test('the original target identity can survive a long recovery only after fresh preflight',()=>{
 const r=run('image_late_unchanged','promote',imageEnv);
 assert.equal(r.status,0,r.stderr);
 assert.ok(r.trace.indexOf('image_preflight')<r.trace.indexOf('proof'));
 assert.ok(r.trace.indexOf('proof')<r.trace.indexOf('image_deploy'));
});

test('a changed target after long recovery fails before signing or deployment',()=>{
 const r=run('image_late_drifted','promote',imageEnv);
 assert.equal(r.status,1);
 assert.match(r.stderr,/IMAGE_CANDIDATE_VERIFICATION: FAIL/);
 assert.ok(r.trace.includes('image_preflight'));
 assert.ok(!r.trace.includes('proof')&&!r.trace.includes('image_deploy'));
});

test('controller setup that consumes its own allowance cannot stage a recovery request',()=>{
 const result=run('controller_setup_elapsed');
 assert.equal(result.status,1);
 assert.equal(result.stderr,'BACKUP_RESTORE_VERIFICATION: FAIL\n'+generic);
 assert.deepEqual(result.trace,['store_close']);
});

test('a late verified worker receipt uses a fresh grant covering the controller export',()=>{
 const result=run('controller_late_receipt');
 assert.equal(result.status,0);assert.equal(result.stderr,'');
 assert.equal(result.stdout,ready+complete);
 assert.deepEqual(result.trace,[...completed,'report','download','manifest','store_close']);
});

test('a fresh GET grant that expires before the controller export deadline cannot download or publish evidence',()=>{
 const result=run('controller_export_short_grant');
 assert.equal(result.status,1);
 assert.equal(result.stderr,'BACKUP_RESTORE_VERIFICATION: FAIL\n'+generic);
 assert.deepEqual(result.trace,[...completed,'report','store_close']);
});

test('a late controller ciphertext transfer cannot publish a recovery manifest',()=>{
 const result=run('controller_export_elapsed');
 assert.equal(result.status,1);
 assert.equal(result.stderr,'BACKUP_RESTORE_VERIFICATION: FAIL\n'+generic);
 assert.deepEqual(result.trace,[...completed,'report','download','store_close']);
});
