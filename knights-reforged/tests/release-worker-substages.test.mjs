import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {spawn,spawnSync} from 'node:child_process';
import {backupDumpWindowMs,copyName,logicalObjectPrefix,protocol,releaseBudget,grantLifetimeSeconds,requestLifetimeMs} from '../deployment/release/protocol.mjs';

const folder=mkdtempSync(join(tmpdir(),'worker-substages-'));after(()=>rmSync(folder,{recursive:true,force:true}));
const worker=new URL('../deployment/release/worker.mjs',import.meta.url),preload=fileURLToPath(new URL('./fixtures/release-worker.mjs',import.meta.url));
const ids=Array.from({length:5},(_,i)=>String(i+1).repeat(8)+'-'+String(i+1).repeat(4)+'-4'+String(i+1).repeat(3)+'-8'+String(i+1).repeat(3)+'-'+String(i+1).repeat(12));
const grant=(now,mode,key='object')=>{const url=new URL('https://recovery.fixture.invalid/'+key);for(const [name,value]of Object.entries({'X-Amz-Algorithm':'AWS4-HMAC-SHA256','X-Amz-Expires':String(grantLifetimeSeconds(mode)),'X-Amz-Date':new Date(now).toISOString().replace(/[-:]|[.]\d{3}/g,''),'X-Amz-Signature':'b'.repeat(64),'X-Amz-SignedHeaders':'host;if-none-match'}))url.searchParams.set(name,value);return url.href;};
const env={PATH:process.env.PATH,NODE_ENV:'production',KINGDOM_PRIVATE_ALPHA:'1',KINGDOM_RELEASE_WORKER:'1',
 RAILWAY_PROJECT_ID:ids[0],RAILWAY_ENVIRONMENT_ID:ids[1],RAILWAY_SERVICE_ID:ids[3],RAILWAY_DEPLOYMENT_ID:ids[4],
 APP_ORIGIN:'https://realm.fixture.invalid',KINGDOM_BACKUP_ORIGIN:'https://recovery.fixture.invalid',
 DATABASE_URL:'postgres://fixture:fixture@game-db.railway.internal/railway',KINGDOM_RESTORE_DATABASE_URL:'postgres://fixture:fixture@verify-db.railway.internal/railway'};
const hash=value=>createHash('sha256').update(value).digest('hex');
const logicalExpected={expectedSourceClusterDigest:hash('1234567890'),expectedSourceState:hash(JSON.stringify({
 state:{cluster:'1234567890',migrations:[{name:'054_account_erasure.sql'}]},population:null}))};
let number=0;
function run(mode,{jobMode='prepare',overrides={},requestAgeMs=0,lifetimeMs=requestLifetimeMs(jobMode),reusable=false,logicalOverrides={}}={}){
 const jobId='gh_123_1_'+'a'.repeat(32),created=Date.now()-requestAgeMs,sha='c'.repeat(40);
 const scope=jobMode==='logical'?logicalObjectPrefix(sha,jobId):'';
 const backup=grant(created,jobMode,scope?scope+'realm.dump.age':undefined);
 const preparedReport=grant(created,jobMode,scope?scope+'logical.json':undefined);
 const request={protocol,mode:jobMode,jobId,sha,candidateDigest:'d'.repeat(64),createdAt:new Date(created).toISOString(),expiresAt:new Date(created+lifetimeMs).toISOString(),
  projectId:ids[0],environmentId:ids[1],gameServiceId:ids[2],workerServiceId:ids[3],sourceHost:'game-db.railway.internal',sourceDatabase:'railway',restoreHost:'verify-db.railway.internal',
  origin:env.APP_ORIGIN,backupOrigin:env.KINGDOM_BACKUP_ORIGIN,backupRecipient:'age1'+'a'.repeat(58),copy:copyName(jobId),urls:{backupPut:backup,backupGet:backup,reportPut:preparedReport},
  ...(reusable?{reusable:true}:{}),...(jobMode==='logical'?{...logicalExpected,...logicalOverrides}:{})};
 const trace=join(folder,'trace-'+number++),forbidden=trace+'-forbidden';writeFileSync(trace,'');
 const result=spawnSync(process.execPath,['--import',preload,fileURLToPath(worker)],{env:{...env,FIXTURE_MODE:mode,FIXTURE_WORKER_URL:worker.href,FIXTURE_TRACE:trace,FIXTURE_FORBIDDEN:forbidden,
  KINGDOM_RELEASE_JOB_REQUEST:Buffer.from(JSON.stringify(request)).toString('base64url'),...overrides},encoding:'utf8',timeout:15000});
 assert.equal(result.error,undefined,'The offline worker subprocess must finish.');
 assert.equal(existsSync(forbidden),false,'Real network, DNS, child processes and unexpected external operations are blocked.');
 assert.doesNotMatch(result.stdout+result.stderr,/SYNTHETIC_UNSAFE_EXCEPTION_DETAIL_MUST_NOT_BE_LOGGED|synthetic-credential-must-not-leak|fixture\.invalid|railway\.internal|postgres:/,'Raw tool/provider output and credentials stay private');
 const timings=[],phasePrefix='PRIVATE_VERIFICATION_PHASE: ';
 const stdout=result.stdout.split('\n').filter(line=>{
  if(!line.startsWith(phasePrefix))return true;
  timings.push(JSON.parse(line.slice(phasePrefix.length)));
  return false;
 }).join('\n');
 const diagnostics=[],progress=[],tables=[],termination=[];
 const stderr=result.stderr.split('\n').filter(line=>{
  if(line.startsWith('PRIVATE_VERIFICATION_TOOL: ')){diagnostics.push(JSON.parse(line.slice('PRIVATE_VERIFICATION_TOOL: '.length)));return false;}
  if(line.startsWith('UPGRADE_PROGRESS: ')){progress.push(JSON.parse(line.slice('UPGRADE_PROGRESS: '.length)));return false;}
  if(line.startsWith('UPGRADE_TABLE: ')){tables.push(JSON.parse(line.slice('UPGRADE_TABLE: '.length)));return false;}
  if(line.startsWith('PRIVATE_RESTORE_TERMINATION: ')){termination.push(line.slice('PRIVATE_RESTORE_TERMINATION: '.length));return false;}
  return true;
 }).join('\n');
 return {...result,stdout,stderr,rawStderr:result.stderr,diagnostics,progress,tables,termination,timings,trace:readFileSync(trace,'utf8').trim().split('\n').filter(Boolean)};
}
const source=['source-pool','source-connect','source-read-only','source-status','source-privacy-schema','source-erasure-status','source-world-population','source-rollback','source-release','source-close'];
const prerequisites=['restore-pool','restore-connect','temporary-directory','cluster-query','advisory-lock','copy-check','storage-check'];
const cleanup=['temporary-cleanup','advisory-unlock','restore-release','restore-close'];
const suffix='. No promotion is authorized; credentials and provider output are withheld.\n';
test('recorded rehearsal completes the read-only source recovery epoch before recovery allocation',()=>{
 const result=run('pool_failure',{reusable:true});
 assert.deepEqual(result.timings.map(({phase,event})=>[phase,event]),[
  ['read-only-source-status','start'],['read-only-source-status','complete'],
  ['source-recovery-epoch','start'],['source-recovery-epoch','complete']
 ]);
 assert.deepEqual(result.trace,[...source,'source-pool','source-connect','source-read-only','source-epoch-settings',
  'source-recovery-epoch','source-epoch-population','source-rollback','source-release','source-close','restore-pool']);
 assert.equal(result.status,1);
 assert.equal(result.stderr,'Private release verification failed at independent-verification-database-connection'+suffix);
});

const logicalDumpTrace=['source-pool','source-connect','source-logical-settings','source-maintenance-lock',
 'source-read-only','source-logical-snapshot-settings','source-snapshot-export','source-recovery-epoch',
 'source-epoch-population','backup','source-discard','source-close'];
const logicalEpochTrace=['source-pool','source-connect','source-read-only','source-epoch-settings',
 'source-recovery-epoch','source-epoch-population','source-rollback','source-release','source-close'];
test('logical backup verifies readback from its exact snapshot without using any restored copy',()=>{
 const result=run('success',{jobMode:'logical',overrides:{KINGDOM_COPY_REGISTRATION_ENABLED:'1'}});
 assert.equal(result.status,0,result.stderr);assert.equal(result.stderr,'');
 assert.deepEqual(result.trace,[...source.slice(0,3),'source-logical-status-deadlines',...source.slice(3),'temporary-directory','storage-check',...logicalDumpTrace,...logicalEpochTrace,
  'archive-list','plain-digest','encryption-space-check','ephemeral-key','ephemeral-recipient','encrypt','remove-plaintext',
  'cipher-digest','encrypted-upload','conditional-duplicate','remove-ciphertext','download-space-check','encrypted-download',
  'decryption-space-check','decrypt','restored-digest','archive-list','remove-downloaded-ciphertext','remove-restored-plaintext',
  'temporary-cleanup','report-upload']);
 assert.ok(requestLifetimeMs('logical')<requestLifetimeMs('prepare'));
});

test('logical backup bounds both age framing and block-rounded peak storage before dumping',()=>{
 const capped=run('logical_large_ceiling',{jobMode:'logical'});
 assert.equal(capped.status,0,capped.stderr);
 assert.equal(capped.trace.filter(step=>step==='encrypted-upload').length,1);
 assert.match(capped.stdout,/plaintext=4948726256 encrypted=4950000000/);
 const smaller=run('logical_large_scratch',{jobMode:'logical'});
 assert.equal(smaller.status,0,smaller.stderr);
 assert.match(smaller.stdout,/plaintext=3932372992 encrypted=3933398608/);
 const insufficient=run('logical_large_low',{jobMode:'logical'});
 assert.equal(insufficient.status,1);
 assert.ok(insufficient.trace.includes('temporary-cleanup'));
 for(const step of ['source-snapshot-export','backup','encrypted-upload','report-upload'])assert.ok(!insufficient.trace.includes(step));
});

test('logical backup stops on a failed one-byte conditional duplicate',()=>{
 const failure=run('logical_conditional_rejected',{jobMode:'logical'});
 assert.equal(failure.status,1);
 assert.equal(failure.trace.filter(step=>step==='encrypted-upload').length,1);
 assert.ok(failure.trace.includes('conditional-duplicate'));
 assert.ok(!failure.trace.includes('encrypted-download')&&!failure.trace.includes('report-upload'));
});

test('logical backup never publishes a report after a successful duplicate rejection and a changed readback',()=>{
 const result=run('readback_digest_mismatch',{jobMode:'logical'});
 assert.equal(result.status,1);
 assert.ok(result.trace.includes('conditional-duplicate')&&result.trace.includes('restored-digest'));
 assert.ok(!result.trace.includes('report-upload'));
});

test('logical backup rejects an incompatible source, busy maintenance or epoch drift without publishing evidence',()=>{
 for(const [mode,options,last] of [
  ['success',{logicalOverrides:{expectedSourceClusterDigest:'f'.repeat(64)}},'source-close'],
  ['success',{logicalOverrides:{expectedSourceState:'f'.repeat(64)}},'temporary-cleanup'],
  ['logical_maintenance_busy',{},'temporary-cleanup'],['logical_epoch_changed',{},'temporary-cleanup']
 ]){
  const result=run(mode,{jobMode:'logical',...options});
  assert.equal(result.status,1);assert.equal(result.trace.at(-1),last);
  assert.equal(result.trace.includes('backup'),mode==='logical_epoch_changed');
  assert.ok(!result.trace.includes('encrypted-upload')&&!result.trace.includes('report-upload'));
 }
});

test('logical backup rejects missing account data or an unauthenticated readback',()=>{
 for(const mode of ['logical_missing_account_data','readback_digest_mismatch']){
  const result=run(mode,{jobMode:'logical'});
  assert.equal(result.status,1);assert.equal(result.trace.at(-1),'temporary-cleanup');
  assert.equal(result.trace.includes('encrypted-upload'),mode==='readback_digest_mismatch');
  assert.ok(!result.trace.includes('report-upload'));
 }
});

for(const [mode,substage,last,tail]of[
 ['pool_failure','database-connection','restore-pool',[]],
 ['connection_failure','database-connection','restore-connect',['restore-close']],
 ['directory_failure','working-directory','temporary-directory',cleanup.slice(1)],
 ['cluster_query_failure','cluster-identity','cluster-query',cleanup],
 ['same_cluster','cluster-identity','cluster-query',cleanup],
 ['lock_query_failure','advisory-lock','advisory-lock',cleanup],
 ['busy_lock','advisory-lock','advisory-lock',cleanup],
 ['copy_query_failure','copy-absence','copy-check',cleanup],
 ['existing_copy','copy-absence','copy-check',cleanup],
 ['space_query_failure','storage-capacity','storage-check',cleanup],
 ['insufficient_space','storage-capacity','storage-check',cleanup],
 ['exact_space_limit','storage-capacity','storage-check',cleanup],
 ['below_rounded_limit','storage-capacity','storage-check',cleanup],
 ['exact_rounded_limit','storage-capacity','storage-check',cleanup],
 ['invalid_block_size','storage-capacity','storage-check',cleanup]
])test('worker fails closed with a fixed substage and unchanged cleanup: '+mode,()=>{
 const result=run(mode);assert.equal(result.status,1);assert.equal(result.stdout,'');
 assert.equal(result.stderr,'Private release verification failed at independent-verification-'+substage+suffix);
 assert.deepEqual(result.trace,[...source,...prerequisites.slice(0,prerequisites.indexOf(last)+1),...tail]);
});

const verifiedTrace=[...source,...prerequisites,'backup','archive-list','plain-digest','encryption-space-check','ephemeral-key','ephemeral-recipient','encrypt','remove-plaintext','cipher-digest',
 'encrypted-upload','conditional-upload','remove-ciphertext','download-space-check','encrypted-download','decryption-space-check','decrypt','restored-digest','archive-list','remove-downloaded-ciphertext',
 'restore-space-check','create-copy','copy-pool','restore-privilege-inspect','restore-privilege-defaults','restore-privilege-verify','copy-close','restore-copy','remove-restored-plaintext','copy-migration-check','copy-pool','world-population-fence','copy-close'];
const successTrace=[...verifiedTrace,...cleanup,'report-upload'];
for(const mode of ['success','one_byte_above_limit','above_rounded_limit','phase_log_failure'])test('successful preparation retains the complete backup and restoration gates: '+mode,()=>{
 const result=run(mode);assert.equal(result.status,0);assert.equal(result.stderr,'');
 assert.equal(result.stdout,'Private release verification completed. No source database was changed.\n');assert.deepEqual(result.trace,successTrace);
});

for(const [mode,last,phase] of [
 ['remove-plaintext','remove-plaintext','backup-encryption'],
 ['remove-ciphertext','remove-ciphertext','conditional-write-enforcement'],
 ['remove-downloaded-ciphertext','remove-downloaded-ciphertext','encrypted-export-round-trip'],
 ['readback_digest_mismatch','restored-digest','encrypted-export-round-trip']
])test('release stops before restore when disposable archive handling fails: '+mode,()=>{
 const result=run(mode);assert.equal(result.status,1);
 assert.equal(result.stderr,'Private release verification failed at '+phase+suffix);
 assert.deepEqual(result.trace,[...verifiedTrace.slice(0,verifiedTrace.indexOf(last)+1),...cleanup]);
 if(last==='remove-downloaded-ciphertext'||last==='restored-digest'){
  assert.equal(result.timings.at(-3).phase,'encrypted-readback-verification');
  assert.equal(result.timings.at(-3).event,'failure');
 }
});

for(const [mode,last,failedGate] of [
 ['encryption_space_lost','encryption-space-check','backup-encryption'],
 ['download_space_lost','download-space-check','encrypted-export-round-trip'],
 ['decryption_space_lost','decryption-space-check','encrypted-export-round-trip'],
 ['restore_space_lost','restore-space-check','isolated-restore'],
 ['oversized_dump','plain-digest','read-only-backup'],
 ['oversized_ciphertext','cipher-digest','encrypted-export'],
 ['dump_hits_limit','backup','read-only-backup'],
 ['decrypt_hits_limit','decrypt','encrypted-export-round-trip']
])test('lost reserve or an oversized archive cannot authorize recovery: '+mode,()=>{
 const result=run(mode);
 assert.equal(result.status,1);
 assert.equal(result.stderr,'Private release verification failed at '+failedGate+suffix);
 assert.deepEqual(result.trace,[...verifiedTrace.slice(0,verifiedTrace.indexOf(last)+1),...cleanup]);
 if(mode.endsWith('_hits_limit'))assert.equal(result.diagnostics.at(-1).signal,'SIGXFSZ');
});

test('a missing kernel file limiter cannot fall back to an unlimited dump',()=>{
 const result=run('file_limiter_missing');
 assert.equal(result.status,1);
 assert.equal(result.diagnostics.at(-1).category,'SPAWN_FAILURE');
 assert.deepEqual(result.trace,[...source,...prerequisites,'file-limiter-unavailable',...cleanup]);
});

test('the measured late-start export can finish verified readback within the enlarged preparation window',()=>{
 const result=run('preparation_with_headroom');
 assert.equal(result.status,0);assert.equal(result.stderr,'');
 assert.deepEqual(result.trace,successTrace);
 const phases=['read-only-source-status','read-only-backup','plaintext-archive-validation','backup-encryption','ciphertext-digest',
  'encrypted-export','conditional-write-enforcement','encrypted-download','encrypted-readback-verification',
  'isolated-restore','copy-migrations-and-preservation','reconciliation','recovery-cleanup','verified-recovery-report'];
 assert.deepEqual(result.timings.map(({phase,event})=>[phase,event]),phases.flatMap(phase=>[[phase,'start'],[phase,'complete']]));
 for(const entry of result.timings){
  const fields=['phase','event','elapsed_ms','request_elapsed_ms','remaining_ms','deadline_reached'];
  if(entry.phase==='ciphertext-digest'&&entry.event==='complete'){
   fields.push('ciphertext_bytes');
   assert.equal(entry.ciphertext_bytes,200500);
  }
  assert.deepEqual(Object.keys(entry).sort(),fields.sort());
  for(const key of ['elapsed_ms','request_elapsed_ms','remaining_ms'])assert.ok(Number.isSafeInteger(entry[key])&&entry[key]>=0);
  assert.equal(entry.deadline_reached,false);
 }
 const upload=result.timings.find(event=>event.phase==='encrypted-export'&&event.event==='start');
 assert.equal(upload.request_elapsed_ms,668000);
 assert.equal(upload.remaining_ms,releaseBudget.preparationMs-668000);
 const readback=result.timings.find(event=>event.phase==='encrypted-readback-verification'&&event.event==='complete');
 assert.equal(readback.request_elapsed_ms,923000);
 assert.equal(readback.remaining_ms,releaseBudget.preparationMs-923000);
});

for(const [mode,expired] of [['preparation_export_deadline',true],['encrypted_upload_failure',false]])test('an unsuccessful first upload identifies the phase without leaking provider data: '+mode,()=>{
 const result=run(mode);
 assert.equal(result.status,1);assert.equal(result.stdout,'');
 assert.equal(result.stderr,'Private release verification failed at encrypted-export'+suffix);
 assert.deepEqual(result.trace,[...successTrace.slice(0,successTrace.indexOf('conditional-upload')),...cleanup]);
 assert.equal(result.timings.find(event=>event.phase==='encrypted-export'&&event.event==='failure').deadline_reached,expired);
 if(expired){
  const failure=result.timings.find(event=>event.phase==='encrypted-export'&&event.event==='failure');
  assert.equal(failure.request_elapsed_ms,releaseBudget.preparationMs);
  assert.equal(failure.remaining_ms,0);
 }
 assert.equal(result.timings.at(-1).phase,'recovery-cleanup');
 assert.equal(result.timings.at(-1).event,'complete');
});

test('an early restore preserves the complete checker and downstream cleanup windows',()=>{
 const result=run('checker_borrowed_time');
 assert.equal(result.status,0);assert.equal(result.stderr,'');
 assert.equal(result.diagnostics[0].timeout_ms,releaseBudget.checkerMaxMs);
 assert.deepEqual(result.trace,successTrace);
});

test('late preparation and restore still reserve the complete checker and reconciliation windows',()=>{
 const result=run('checker_shared_limit');
 assert.equal(result.status,0);assert.equal(result.stderr,'');
 assert.equal(result.timings.find(event=>event.phase==='isolated-restore'&&event.event==='start').remaining_ms,releaseBudget.restoreMs+5000);
 assert.equal(result.diagnostics[0].timeout_ms,releaseBudget.checkerMaxMs);
 assert.deepEqual(result.trace,successTrace);
});

test('a checker result at the shared cutoff fails closed without reconciliation or a report',()=>{
 const result=run('checker_shared_expiry',{overrides:{KINGDOM_COPY_REGISTRATION_ENABLED:'1'}});
 assert.equal(result.status,1);assert.equal(result.stdout,'');
 assert.equal(result.stderr,'Private release verification failed at copy-migrations-and-preservation'+suffix);
 assert.equal(result.diagnostics[0].timeout_ms,releaseBudget.checkerMaxMs);
 assert.deepEqual(result.trace,[...verifiedTrace.slice(0,verifiedTrace.indexOf('copy-migration-check')+1),...cleanup]);
});

test('existing independent population requires its public key before backup or restore allocation',()=>{
 const result=run('world_missing_key');assert.equal(result.status,1);assert.equal(result.stdout,'');
 assert.equal(result.stderr,'Private release verification failed at read-only-source-status'+suffix);assert.deepEqual(result.trace,source);
});
test('plaintext cleanup failure blocks preservation and successful evidence',()=>{
 const result=run('remove-restored-plaintext');
 assert.equal(result.status,1);
 assert.equal(result.stderr,'Private release verification failed at isolated-restore'+suffix);
 assert.deepEqual(result.trace,[...verifiedTrace.slice(0,verifiedTrace.indexOf('remove-restored-plaintext')+1),...cleanup]);
});

test('independent population fence follows migration verification and precedes every successful report',()=>{
 const result=run('world_present',{overrides:{KINGDOM_GRAVEYARD_VERIFY_KEY:'synthetic-public-key'}});assert.equal(result.status,0);assert.equal(result.stderr,'');assert.deepEqual(result.trace,successTrace);
});
test('failed population reconciliation cannot upload or register successful recovery',()=>{
 const result=run('world_copy_failure',{overrides:{KINGDOM_GRAVEYARD_VERIFY_KEY:'synthetic-public-key',KINGDOM_COPY_REGISTRATION_ENABLED:'1'}});assert.equal(result.status,1);assert.equal(result.stdout,'');
 assert.equal(result.stderr,'Private release verification failed at copy-world-population-reconciliation'+suffix);
 assert.deepEqual(result.trace,[...verifiedTrace,...cleanup]);
 assert.ok(!result.trace.some(event=>event.startsWith('registration-')||event==='report-upload'));
});

test('a later backup failure retains its existing gate and never uploads recovery or a report',()=>{
 const result=run('backup_failure');assert.equal(result.status,1);assert.equal(result.stdout,'');
 assert.equal(result.stderr,'Private release verification failed at read-only-backup'+suffix);
 assert.deepEqual(result.trace,[...source,...prerequisites,'backup',...cleanup]);
});

test('a report upload failure retains its existing gate and does not publish a fallback failure envelope',()=>{
 const result=run('report_failure');assert.equal(result.status,1);assert.equal(result.stdout,'');
 assert.equal(result.stderr,'Private release verification failed at verified-recovery-report'+suffix);assert.deepEqual(result.trace,successTrace);
});

for(const [mode,gate,trace,overrides]of[
 ['bad_worker_identity','configuration',[],{RAILWAY_SERVICE_ID:ids[2]}],
 ['bad_candidate','candidate-fingerprint',[],{}],
 ['source_failure','read-only-source-status',source.slice(0,2),{}]
])test('earlier failures keep their original diagnostics: '+mode,()=>{
 const result=run(mode,{overrides});assert.equal(result.status,1);assert.equal(result.stdout,'');
 assert.equal(result.stderr,'Private release verification failed at '+gate+suffix);assert.deepEqual(result.trace,trace);
});

test('a startup at the dump cutoff opens no database or report connection',()=>{
 const result=run('success',{requestAgeMs:backupDumpWindowMs});
 assert.equal(result.status,1);assert.deepEqual(result.trace,[]);assert.equal(result.stdout,'');
});

test('startup time reduces the dump allowance and a stalled dump cannot reach export',()=>{
 const result=run('backup_stalls');
 assert.equal(result.status,1);
 assert.equal(result.stderr,'Private release verification failed at read-only-backup'+suffix);
 assert.deepEqual(result.trace,[...source,...prerequisites,'backup','timeout-armed','timeout-fired',...cleanup]);
 assert.equal(result.diagnostics.at(-1).category,'TIMEOUT');
 assert.equal(result.diagnostics.at(-1).timeout_ms,backupDumpWindowMs-43019);
});

test('only a dump that finishes before the cutoff can use the remaining preparation budget',()=>{
 const late=run('backup_at_cutoff');
 assert.equal(late.status,1);
 assert.deepEqual(late.trace,[...source,...prerequisites,'backup',...cleanup]);
 assert.equal(late.timings.find(event=>event.phase==='read-only-backup'&&event.event==='failure').deadline_reached,true);
 const timely=run('backup_before_cutoff');
 assert.equal(timely.status,0);
 assert.deepEqual(timely.trace,successTrace);
 const validation=timely.timings.find(event=>event.phase==='plaintext-archive-validation'&&event.event==='start');
 assert.equal(validation.remaining_ms,releaseBudget.backupExportReserveMs+1);
});

test('observed early preparation lends restore time and leaves the full checker window',()=>{
 const result=run('restore_borrowed_time');
 assert.equal(result.status,0,result.stderr);
 assert.deepEqual(result.trace,successTrace);
 const restore=result.timings.find(event=>event.phase==='isolated-restore'&&event.event==='start');
 assert.equal(restore.request_elapsed_ms,445696);
 assert.equal(restore.remaining_ms,releaseBudget.preparationMs+releaseBudget.restoreMs-445696);
 assert.equal(result.diagnostics[0].timeout_ms,releaseBudget.checkerMaxMs);
});

test('a restore reaching its shared deadline fails closed before the checker or report',()=>{
 const result=run('restore_shared_expiry',{overrides:{KINGDOM_COPY_REGISTRATION_ENABLED:'1'}});
 assert.equal(result.status,1);
 assert.equal(result.stderr,'Private release verification failed at isolated-restore'+suffix);
 const failure=result.timings.find(event=>event.phase==='isolated-restore'&&event.event==='failure');
 assert.equal(failure.request_elapsed_ms,releaseBudget.preparationMs+releaseBudget.restoreMs);
 assert.equal(failure.remaining_ms,0);
 assert.deepEqual(result.trace,[...verifiedTrace.slice(0,verifiedTrace.indexOf('restore-copy')+1),...cleanup]);
});

test('a shorter request trims restore and preserves the full checker reserve',()=>{
 const result=run('restore_short_request',{lifetimeMs:requestLifetimeMs('prepare')-360000});
 assert.equal(result.status,0,result.stderr);
 assert.deepEqual(result.trace,successTrace);
 assert.equal(result.timings.find(event=>event.phase==='isolated-restore'&&event.event==='start').remaining_ms,
  releaseBudget.preparationMs+releaseBudget.restoreMs-445696-360000);
 assert.equal(result.diagnostics[0].timeout_ms,releaseBudget.checkerMaxMs);
});

for(const [mode,receipt]of[
 ['restore_stalls','CONFIRMED'],['restore_backend_lingers','UNCONFIRMED'],['restore_backend_unreadable','UNCONFIRMED']
])test('a failed atomic restore reports exact-copy termination evidence and cannot proceed: '+mode,()=>{
 const result=run(mode);
 assert.equal(result.status,1);assert.equal(result.stdout,'');
 assert.deepEqual(result.trace.slice(-6),['kill-SIGKILL',cleanup[0],'restore-session-check',...cleanup.slice(1)]);
 assert.deepEqual(result.termination,['REQUESTED',receipt]);
 assert.ok(result.trace.indexOf('kill-SIGTERM')<result.trace.indexOf('kill-SIGKILL'));
 assert.ok(!result.trace.includes('copy-migration-check')&&!result.trace.includes('report-upload'));
 assert.equal(result.diagnostics.at(-1).category,'TIMEOUT');
 assert.equal(result.diagnostics.at(-1).timeout_ms,releaseBudget.preparationMs+releaseBudget.restoreMs-445696-407);
 assert.equal(result.diagnostics.at(-1).signal,'SIGKILL');
});

for(const mode of ['cleanup_failure','unlock_failure','pool_close_failure','cleanup_stalls'])test('incomplete scratch cleanup blocks report and registration: '+mode,()=>{
 const result=run(mode,{overrides:{KINGDOM_COPY_REGISTRATION_ENABLED:'1'}});
 assert.equal(result.status,1);assert.equal(result.stdout,'');
 assert.ok(result.trace.includes('temporary-cleanup'));
 assert.ok(!result.trace.includes('report-upload')&&!result.trace.includes('registration-write'));
 assert.equal(result.stderr,mode==='cleanup_stalls'?'PRIVATE_VERIFICATION_DEADLINE: STOP\n':
  'Private release verification failed at recovery-cleanup'+suffix);
 if(mode!=='cleanup_stalls')assert.deepEqual(result.trace.slice(-cleanup.length),cleanup);
});

test('a stalled journal check exits after its cleanup allowance without reporting success',()=>{
 const result=run('journal_stalls',{overrides:{KINGDOM_ERASURE_RECONCILIATION_REQUIRED:'1',KINGDOM_ERASURE_JOURNAL_URL:'https://journal.fixture.invalid/',
  KINGDOM_ERASURE_VERIFY_KEY:'synthetic-key',KINGDOM_ERASURE_JOURNAL_READ_TOKEN:'synthetic-journal-token',KINGDOM_ERASURE_SCOPE_DIGEST:'9'.repeat(64)}});
 assert.equal(result.status,1);assert.equal(result.stdout,'');
 assert.equal(result.stderr,'PRIVATE_VERIFICATION_DEADLINE: STOP\n');
 assert.ok(result.trace.includes('erasure-fence'));assert.ok(!result.trace.includes('report-upload'));
});

test('a leaked handle after report and cleanup cannot keep the worker alive',()=>{
 const result=run('lingering_handle');
 assert.equal(result.status,1);
 assert.deepEqual(result.trace,successTrace);
 assert.equal(result.stderr,'PRIVATE_VERIFICATION_DEADLINE: STOP\n');
});

test('post-deployment verification stays read-only and skips all restore prerequisites',()=>{
 const result=run('success',{jobMode:'verify'});assert.equal(result.status,0);assert.equal(result.stderr,'');
 assert.equal(result.stdout,'Private release verification completed. No source database was changed.\n');assert.deepEqual(result.trace,[...source,'report-upload']);
});

for(const [mode,expected,events]of[
 ['success','PASS',['report-upload','registration-write']],
 ['registration_failure','FAIL',['report-upload','registration-write']],
 ['registration_identity_failure','FAIL',['report-upload']]
])test('opt-in registration is ordered after verified report upload and failure is metadata-only: '+mode,()=>{
 const result=run(mode,{overrides:{KINGDOM_COPY_REGISTRATION_ENABLED:'1',KINGDOM_COPY_REGISTRATION_DATABASE_URL:'synthetic-credential-must-not-leak'}});
 assert.equal(result.status,0);assert.equal(result.stderr,expected==='FAIL'?'COPY_REGISTRATION: FAIL\n':'');assert.equal(result.stdout,(expected==='PASS'?'COPY_REGISTRATION: PASS\n':'')+'Private release verification completed. No source database was changed.\n');
 assert.deepEqual(result.trace,[...verifiedTrace,'registration-identity',...cleanup,...events]);
});
test('an opt-in report upload failure cannot register or be swallowed by optional error handling',()=>{
 const result=run('report_failure',{overrides:{KINGDOM_COPY_REGISTRATION_ENABLED:'1'}});assert.equal(result.status,1);assert.equal(result.stdout,'');
 assert.equal(result.stderr,'Private release verification failed at verified-recovery-report'+suffix);
 assert.deepEqual(result.trace,[...verifiedTrace,'registration-identity',...cleanup,'report-upload']);
});
test('an opt-in migration failure cannot capture identity, upload success or register metadata',()=>{
 const result=run('migration_failure',{overrides:{KINGDOM_COPY_REGISTRATION_ENABLED:'1'}});assert.equal(result.status,1);assert.equal(result.stdout,'');
 assert.equal(result.stderr,'Private release verification failed at copy-migrations-and-preservation'+suffix);
 assert.ok(!result.trace.some(event=>event.startsWith('registration-')||event==='report-upload'));
});
test('post-deployment verify skips registration even if its future opt-in is enabled',()=>{
 const result=run('success',{jobMode:'verify',overrides:{KINGDOM_COPY_REGISTRATION_ENABLED:'1'}});
 assert.equal(result.status,0);assert.equal(result.stdout,'Private release verification completed. No source database was changed.\n');assert.deepEqual(result.trace,[...source,'report-upload']);
});

test('an invalid verification report cannot be certified by the optional registration catch',()=>{
 const result=run('invalid_migration_report',{overrides:{KINGDOM_COPY_REGISTRATION_ENABLED:'1'}});assert.equal(result.status,1);assert.equal(result.stdout,'');
 assert.equal(result.stderr,'COPY_REGISTRATION: FAIL\nPrivate release verification failed at verified-recovery-report'+suffix);
 assert.ok(!result.trace.includes('report-upload'));assert.ok(!result.trace.includes('registration-write'));
});


for(const [mode,category,exitCode,signal]of[
 ['migration_failure','EXIT_NONZERO',1,null],
 ['migration_signal','SIGNAL',null,'SIGKILL'],
 ['migration_unknown_signal','SIGNAL',null,null],
 ['migration_spawn_throw','SPAWN_FAILURE',null,null],
 ['migration_spawn_event_error','SPAWN_FAILURE',null,null],
 ['migration_timeout','TIMEOUT',null,'SIGTERM'],
 ['migration_output_limit_zero','OUTPUT_LIMIT',0,null],
 ['migration_output_limit_signal','OUTPUT_LIMIT',null,'SIGTERM']
])test('tool failure retains only bounded termination metadata and never certifies recovery: '+mode,()=>{
 const result=run(mode,{overrides:{KINGDOM_COPY_REGISTRATION_ENABLED:'1'}});
 assert.equal(result.status,1);assert.equal(result.stdout,'');
 assert.equal(result.stderr,'Private release verification failed at copy-migrations-and-preservation'+suffix);
 assert.equal(result.diagnostics.length,2,'one start and one failure even after error/duplicate close events');
 const {timeout_ms:checkerTimeout}=result.diagnostics[0];
 assert.ok(checkerTimeout>0&&checkerTimeout<=releaseBudget.checkerMaxMs);
 assert.deepEqual(result.diagnostics[0],{gate:'copy-migrations-and-preservation',event:'start',elapsed_ms:0,timeout_ms:checkerTimeout});
 const failure=result.diagnostics[1];
 assert.deepEqual(Object.keys(failure).sort(),['category','elapsed_ms','event','exit_code','gate','signal','timeout_ms']);
 assert.equal(failure.gate,'copy-migrations-and-preservation');assert.equal(failure.event,'failure');assert.equal(failure.category,category);
 assert.equal(failure.timeout_ms,checkerTimeout);assert.ok(Number.isSafeInteger(failure.elapsed_ms)&&failure.elapsed_ms>=0&&failure.elapsed_ms<15000);
 assert.equal(failure.exit_code,exitCode);assert.equal(failure.signal,signal);
 assert.deepEqual(result.trace.slice(-cleanup.length),cleanup,'plaintext cleanup and lock/connection cleanup remain intact');
 assert.ok(!result.trace.some(event=>event.startsWith('registration-')||event==='report-upload'));
 if(mode==='migration_timeout'){
  assert.ok(result.trace.includes('timeout-armed')&&result.trace.includes('timeout-fired'));
  assert.equal(result.trace.filter(event=>event==='kill-SIGTERM').length,1,'one SIGTERM at the original deadline, no tool retry');
 }
});

test('exact stdout limit remains accepted, while excess output cannot succeed with exit zero',()=>{
 const accepted=run('migration_output_at_limit');assert.equal(accepted.status,0);assert.equal(accepted.stderr,'');
 assert.deepEqual(accepted.trace,successTrace);assert.equal(accepted.diagnostics.length,1);
 const exceeded=run('migration_output_limit_zero');assert.equal(exceeded.status,1);
 assert.equal(exceeded.diagnostics.at(-1).category,'OUTPUT_LIMIT');assert.equal(exceeded.diagnostics.at(-1).exit_code,0);
});

const upgradePhases=['population','snapshot-before','migrate','snapshot-after','preservation-compare','migrate-replay','snapshot-replay','replay-compare'];
const expectedProgress=upgradePhases.flatMap((phase,i)=>['start','complete'].map((event,j)=>({phase,event,elapsed_ms:i*2+j})));
for(const mode of ['migration_progress_valid','migration_progress_spoof'])test('strict progress is fixed-shape, ordered, bounded and deduplicated: '+mode,()=>{
 const result=run(mode);assert.equal(result.status,0);assert.equal(result.stderr,'');
 assert.deepEqual(result.progress,expectedProgress);
 assert.equal(result.diagnostics.length,1);assert.deepEqual(result.trace,successTrace);
 assert.equal(result.rawStderr.split('\n').filter(line=>line.startsWith('UPGRADE_PROGRESS: ')).length,16);
});
test('progress from unrelated subprocesses is discarded even with the exact allowed prefix',()=>{
 const result=run('backup_progress_spoof');assert.equal(result.status,0);assert.deepEqual(result.progress,[]);
 assert.deepEqual(result.trace,successTrace);
});
test('well-formed progress does not authorize success after the checker fails',()=>{
 const result=run('migration_progress_failure',{overrides:{KINGDOM_COPY_REGISTRATION_ENABLED:'1'}});
 assert.equal(result.status,1);assert.deepEqual(result.progress,expectedProgress.slice(0,3));
 assert.equal(result.diagnostics.at(-1).category,'EXIT_NONZERO');
 assert.ok(!result.trace.some(event=>event.startsWith('registration-')||event==='report-upload'));
 assert.deepEqual(result.trace.slice(-cleanup.length),cleanup);
});


test('real local child deadline and spawn error retain safe metadata without database/network access',{timeout:5000},async()=>{
 // Load the actual inline runtime implementation without invoking the private
 // worker entrypoint, its environment guard or any external database boundary.
 const source=readFileSync(worker,'utf8'),runtime=source.slice(source.indexOf('const toolGates='),source.indexOf('\nfunction pgEnvironment'));
 const messages=[];
 const execute=new Function('spawn','setTimeout','clearTimeout','process','console',"let gate='copy-migrations-and-preservation';\n"+runtime+'\nreturn execute;')(
  spawn,setTimeout,clearTimeout,process,{error:line=>messages.push(line)});
 await assert.rejects(execute(process.execPath,['-e','setTimeout(()=>process.exit(0),1000)'],{env:{PATH:process.env.PATH},timeout:30}),/Private verification tool failed/);
 const timeout=JSON.parse(messages.at(-1).slice('PRIVATE_VERIFICATION_TOOL: '.length));
 assert.equal(timeout.category,'TIMEOUT');assert.equal(timeout.timeout_ms,30);assert.equal(timeout.signal,'SIGTERM');
 assert.ok(Number.isSafeInteger(timeout.elapsed_ms)&&timeout.elapsed_ms>=0);
 await assert.rejects(execute('/nonexistent-kingdom-verification-test-executable',[],{env:{PATH:process.env.PATH},timeout:30}),/Private verification tool failed/);
 const missing=JSON.parse(messages.at(-1).slice('PRIVATE_VERIFICATION_TOOL: '.length));
 assert.equal(missing.category,'SPAWN_FAILURE');assert.equal(missing.signal,null);assert.equal(missing.exit_code,null);
 assert.doesNotMatch(messages.join('\n'),/nonexistent-|setTimeout|PATH|Private verification tool failed/);
});


for(const mode of ['privilege_target_not_empty','privilege_defaults_failure','privilege_schema_default'])test('unsafe restore privilege preparation prevents restore and success evidence: '+mode,()=>{
 const result=run(mode);assert.equal(result.status,1);assert.equal(result.stdout,'');
 assert.equal(result.stderr,'Private release verification failed at isolated-restore'+suffix);
 assert.ok(result.trace.includes('restore-privilege-inspect'));
 assert.equal(result.trace.includes('restore-copy'),false);assert.equal(result.trace.includes('copy-migration-check'),false);
 assert.equal(result.trace.includes('report-upload'),false);assert.equal(result.trace.includes('registration-write'),false);
 assert.ok(result.trace.includes('copy-close'));assert.deepEqual(result.trace.slice(-cleanup.length),cleanup);
});

for(const mode of ['later_erasure_missing_guard','later_world_missing_key'])test('schema 055 still detects protected privacy history before backup: '+mode,()=>{
 const result=run(mode);assert.equal(result.status,1);assert.equal(result.stdout,'');
 assert.equal(result.stderr,'Private release verification failed at read-only-source-status'+suffix);assert.deepEqual(result.trace,source);
 assert.equal(result.trace.includes('backup'),false);
});


test('per-table progress forwards only bounded aggregate records in the active snapshot phase',()=>{
 const result=run('migration_table_progress');assert.equal(result.status,0);assert.equal(result.stderr,'');assert.deepEqual(result.progress,expectedProgress);
 assert.deepEqual(result.tables,['snapshot-before','snapshot-after','snapshot-replay'].map(phase=>({phase,table:'battles',rows:1002,duration_ms:1,elapsed_ms:upgradePhases.indexOf(phase)*2})));
 assert.doesNotMatch(JSON.stringify(result.tables),/PRIVATE_|UNSAFE_|SELECT|postgres/);assert.deepEqual(result.trace,successTrace);
});
test('table timings cannot certify a failed checker or create a recovery registration',()=>{
 const result=run('migration_table_progress_failure',{overrides:{KINGDOM_COPY_REGISTRATION_ENABLED:'1'}});assert.equal(result.status,1);assert.equal(result.stdout,'');assert.equal(result.tables.length,1);
 assert.equal(result.diagnostics.at(-1).category,'EXIT_NONZERO');assert.ok(!result.trace.some(event=>event.startsWith('registration-')||event==='report-upload'));assert.deepEqual(result.trace.slice(-cleanup.length),cleanup);
});

test('the real Linux file limiter allows exact output and blocks a byte beyond it',{timeout:5000,skip:process.platform!=='linux'},async()=>{
 const text=readFileSync(worker,'utf8'),runtime=text.slice(text.indexOf('const toolGates='),text.indexOf('\nfunction pgEnvironment'));
 const messages=[];
 const execute=new Function('spawn','setTimeout','clearTimeout','process','console',"let gate='read-only-backup';\n"+runtime+'\nreturn execute;')(
  spawn,setTimeout,clearTimeout,process,{error:line=>messages.push(line)});
 const output=join(folder,'capped-archive'),writer="require('node:fs').writeFileSync(process.argv[1],Buffer.alloc(Number(process.argv[2])))";
 const run=size=>execute(process.execPath,['-e',writer,output,String(size)],{timeout:2000,maxFileBytes:4096n});
 await run(4096);
 assert.equal(readFileSync(output).byteLength,4096);
 await assert.rejects(run(4097),/Private verification tool failed/);
 assert.equal(readFileSync(output).byteLength,4096);
 const failure=JSON.parse(messages.at(-1).slice('PRIVATE_VERIFICATION_TOOL: '.length));
 assert.ok(['EXIT_NONZERO','SIGNAL'].includes(failure.category));
});

test('real timeout removes a stubborn descendant after the restore leader exits',{timeout:8000,skip:process.platform!=='linux'},async()=>{
 const text=readFileSync(worker,'utf8'),runtime=text.slice(text.indexOf('const toolGates='),text.indexOf('\nfunction pgEnvironment'));
 const marker=join(folder,'stubborn-descendant'),abort=new AbortController(),messages=[];
 let leader;
 const execute=new Function('spawn','setTimeout','clearTimeout','process','console',"let gate='isolated-restore';\n"+runtime+'\nreturn execute;')(
  (...args)=>(leader=spawn(...args)),setTimeout,clearTimeout,process,{error:line=>messages.push(line)});
 const nested="process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},100)";
 const parent="require('node:child_process').spawn(process.execPath,['-e',process.argv[2],process.argv[1]],{stdio:'ignore'}).unref();setInterval(()=>{},100)";
 const result=execute(process.execPath,['-e',parent,marker,nested],{timeout:4500,signal:abort.signal}).then(()=>null,error=>error);
 let descendant;
 const isRunning=()=>{
  try{return !/\) [ZX] /.test(readFileSync('/proc/'+descendant+'/stat','utf8'));}catch(error){if(error.code==='ENOENT')return false;throw error;}
 };
 try{
  for(let i=0;i<100&&!existsSync(marker);i++)await delay(20);
  descendant=Number(readFileSync(marker,'utf8'));
  assert.equal(isRunning(),true,'Wait for the descendant to install its SIGTERM handler');
  abort.abort();
  assert.match((await result)?.message??'',/Private verification tool failed/);
  for(let i=0;i<50&&isRunning();i++)await delay(20);
  assert.equal(isRunning(),false,'SIGKILL also reaches helpers without inherited stdio');
  assert.equal(JSON.parse(messages.at(-1).slice('PRIVATE_VERIFICATION_TOOL: '.length)).category,'TIMEOUT');
 }finally{
  abort.abort();
  if(leader?.pid)try{process.kill(-leader.pid,'SIGKILL');}catch(error){if(error.code!=='ESRCH')throw error;}
 }
});
