// Offline fixture for the real worker entrypoint. Only external boundaries are
// replaced; request/environment guards, assertions, report checks and catch run.
import assert from 'node:assert/strict';
import {registerHooks,syncBuiltinESMExports} from 'node:module';
import {appendFileSync} from 'node:fs';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {setTimeout as realSetTimeout,clearTimeout as realClearTimeout} from 'node:timers';
import http from 'node:http';import https from 'node:https';
import net from 'node:net';import tls from 'node:tls';
import dns from 'node:dns';import dgram from 'node:dgram';
import child from 'node:child_process';import workers from 'node:worker_threads';
import {backupDumpWindowMs,checkJobReport,releaseBudget,requestLifetimeMs} from '../../deployment/release/protocol.mjs';

const mode=process.env.FIXTURE_MODE;
const stalledRestore=['restore_stalls','restore_backend_lingers','restore_backend_unreadable'].includes(mode);
const request=JSON.parse(Buffer.from(process.env.KINGDOM_RELEASE_JOB_REQUEST,'base64url'));
const slowStages={prepareMs:releaseBudget.preparationMs-5000,restoreMs:releaseBudget.restoreMs-5000};
const observedPreparation={prepareMs:445696,restoreSetupMs:407};
const observedRestoreWindow=releaseBudget.preparationMs+releaseBudget.restoreMs-observedPreparation.prepareMs;
const recoveryTiming={
 checker_borrowed_time:{prepareMs:600000,restoreMs:527000,checkerMs:768000},
 checker_shared_limit:{...slowStages,checkerMs:releaseBudget.checkerMaxMs-1},
 checker_shared_expiry:{...slowStages,checkerMs:releaseBudget.checkerMaxMs},
 restore_borrowed_time:{...observedPreparation,restoreMs:observedRestoreWindow-1,checkerMs:releaseBudget.checkerMaxMs-1},
 restore_shared_expiry:{...observedPreparation,restoreMs:observedRestoreWindow},
 restore_short_request:{...observedPreparation,restoreMs:observedRestoreWindow-360001}
}[mode]??(stalledRestore?observedPreparation:undefined);
const preparationTiming={
 preparation_with_headroom:{beforeUploadMs:668000,uploadMs:70000,conditionalMs:65000,downloadMs:120000},
 preparation_export_deadline:{beforeUploadMs:releaseBudget.preparationMs-1000,uploadMs:1000}
}[mode];
const dumpTiming={
 backup_stalls:{startMs:43019},
 backup_at_cutoff:{startMs:43019,finishAtMs:backupDumpWindowMs},
 backup_before_cutoff:{startMs:43019,finishAtMs:backupDumpWindowMs-1}
}[mode];
const issuedAt=Date.parse(request.createdAt);
let clock=issuedAt+(dumpTiming?.startMs??0);
const fixedClock=recoveryTiming||preparationTiming||dumpTiming;
if(fixedClock)Date.now=()=>clock;
const secret='SYNTHETIC_UNSAFE_EXCEPTION_DETAIL_MUST_NOT_BE_LOGGED';
const record=label=>appendFileSync(process.env.FIXTURE_TRACE,label+'\n');
const fail=()=>{const error=new Error(secret);error.gate=secret;error.category=secret;throw error;};
const block=()=>{appendFileSync(process.env.FIXTURE_FORBIDDEN,'blocked\n');return fail();};
if(mode==='phase_log_failure'){
 const log=console.log;
 console.log=(line,...args)=>{
  if(line.startsWith('PRIVATE_VERIFICATION_PHASE: ')&&line.includes('"phase":"recovery-cleanup"'))return fail();
  log(line,...args);
 };
}
for(const [module,names]of[[http,['request','get']],[https,['request','get']],[net,['connect','createConnection']],
 [tls,['connect']],[dns,['lookup','resolve']],[dns.promises,['lookup','resolve']],[dgram,['createSocket']],
 [child,['spawn','exec','execFile','fork','spawnSync','execSync','execFileSync']],[workers,['Worker']]])for(const name of names)module[name]=block;
syncBuiltinESMExports();globalThis.fetch=block;

const status={accounts:452,bots:450,active_bots:450,schemaHead:request.mode==='verify'||mode.startsWith('later_')?'055_achievement_gold_lookup.sql':'054_account_erasure.sql',initialized:true,sourceBytes:mode.startsWith('logical_large_')?'20700000000':'2000000',clusterId:'1234567890'};
const plain={sha256:'1'.repeat(64),bytes:200000},cipher={sha256:'2'.repeat(64),bytes:200500};
const temporary='/offline-worker-only/kingdom-release-fixture';
const snapshot='00000003-0000001B-1';
let sourceEpochReads=0;
const source={
 async connect(){record('source-connect');if(mode==='source_failure')return fail();return {
  async query(sql){
   if(sql==='BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'){record('source-read-only');return {rows:[]};}
   if(request.mode==='logical'&&sql==="SET LOCAL statement_timeout='20s'; SET LOCAL transaction_timeout='30s'"){record('source-logical-status-deadlines');return {rows:[]};}
   if(sql==='ROLLBACK'){record('source-rollback');return {rows:[]};}
   if(sql==="SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE name='054_account_erasure.sql') AS installed"){record('source-privacy-schema');return {rows:[{installed:true}]};}
   if(sql==='SELECT EXISTS(SELECT 1 FROM account_erasures) AS recorded'){record('source-erasure-status');return {rows:[{recorded:mode==='later_erasure_missing_guard'}]};}
   if(sql==='SELECT EXISTS(SELECT 1 FROM abandoned_kingdoms) OR EXISTS(SELECT 1 FROM graveyard_operations) AS recorded'){record('source-world-population');return {rows:[{recorded:mode.startsWith('world_')||mode==='later_world_missing_key'}]};}
   if(sql.includes('FROM accounts')&&sql.includes('pg_control_system()')){record('source-status');return {rows:[status]};}
   if(request.mode==='logical'){
    if(sql==="SET statement_timeout='5s'"){record('source-logical-settings');return {rows:[]};}
    if(sql.includes('pg_catalog.pg_try_advisory_lock_shared')){record('source-maintenance-lock');return {rows:[{expansion:true,migration:mode!=='logical_maintenance_busy'}]};}
    if(sql.startsWith('SET LOCAL idle_in_transaction_session_timeout=')){record('source-logical-snapshot-settings');return {rows:[]};}
    if(sql.includes('pg_catalog.pg_export_snapshot()')){record('source-snapshot-export');return {rows:[{snapshot,cluster:status.clusterId}]};}
   }
   if(request.reusable===true||request.mode==='logical'){
    if(sql==="SET LOCAL statement_timeout='5s'; SET LOCAL search_path=public,pg_catalog; SET LOCAL TIME ZONE 'UTC'"){record('source-epoch-settings');return {rows:[]};}
    if(sql.includes('AS bot_registry')){
     record('source-recovery-epoch');sourceEpochReads++;
     const schemaHead=mode==='logical_epoch_changed'&&sourceEpochReads===2?'055_achievement_gold_lookup.sql':status.schemaHead;
     return {rows:[{cluster:status.clusterId,migrations:[{name:schemaHead}]}]};
    }
    if(sql==="SELECT to_regclass('expansion_bot_cohorts') AS installed"){record('source-epoch-population');return {rows:[{installed:null}]};}
   }
   return block();
  },release(discard){record(discard?'source-discard':'source-release');}
 };},async end(){record('source-close');}
};
const restore={
 async connect(){record('restore-connect');if(mode==='connection_failure')return fail();return {
  async query(sql,values){
   if(sql==='SELECT system_identifier::text AS id FROM pg_control_system()'){
    record('cluster-query');if(mode==='cluster_query_failure')return fail();
    return {rows:[{id:mode==='same_cluster'?status.clusterId:'0987654321'}]};
   }
   if(sql==='SELECT pg_try_advisory_lock(61824087) AS acquired'){
    record('advisory-lock');if(mode==='lock_query_failure')return fail();return {rows:[{acquired:mode!=='busy_lock'}]};
   }
   if(sql==='SELECT count(*)::int AS n FROM pg_database WHERE datname=$1'){
    record('copy-check');assert.deepEqual(values,[request.copy]);if(mode==='copy_query_failure')return fail();return {rows:[{n:mode==='existing_copy'?1:0}]};
   }
   if(sql==='SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_stat_activity WHERE datname=$1) AS active'){
    record('restore-session-check');assert.deepEqual(values,[request.copy]);if(mode==='restore_backend_unreadable')return fail();
    return {rows:[{active:mode==='restore_backend_lingers'}]};
   }
   if(sql==='SELECT pg_advisory_unlock(61824087)'){record('advisory-unlock');if(mode==='unlock_failure')return fail();return {rows:[]};}
   return block();
  },release(){record('restore-release');}
 };},async end(){record('restore-close');if(mode==='pool_close_failure')return fail();}
};
const copy={async query(sql){
 if(sql.startsWith('SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_proc')){record('restore-privilege-inspect');return {rows:[{present:mode==='privilege_target_not_empty'}]};}
 if(sql.startsWith('SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_default_acl')){record('restore-privilege-verify');return {rows:[{public_execute:mode==='privilege_schema_default'}]};}
 if(sql==='ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC'){record('restore-privilege-defaults');if(mode==='privilege_defaults_failure')return fail();return {rows:[]};}
 return block();
},async end(){record('copy-close');}};
let currentTool,expectedToolTimer,phaseWatchdogMs,storageChecks=0;
const phases=['population','snapshot-before','migrate','snapshot-after','preservation-compare','migrate-replay','snapshot-replay','replay-compare'];
const progressLines=phases.flatMap((phase,i)=>['start','complete'].map((event,j)=>'UPGRADE_PROGRESS: '+JSON.stringify({phase,event,elapsed_ms:i*2+j})+'\n'));
const fixture={
 setTimeout(callback,ms){
  const isToolTimer=expectedToolTimer!==undefined;
  if(isToolTimer){
   if(currentTool==='backup'&&!dumpTiming||currentTool==='restore-copy'&&!fixedClock)assert.ok(ms>0&&ms<=expectedToolTimer,'The tool is bounded by its remaining window');
   else assert.equal(ms,expectedToolTimer,'The subprocess must observe its configured deadline');
   expectedToolTimer=undefined;
  }
  else phaseWatchdogMs=ms;
  assert.ok(ms>=0&&ms<=requestLifetimeMs(request.mode),'Every watchdog is bounded by the request lifetime');
  const short=isToolTimer&&(mode==='migration_timeout'&&currentTool==='copy-migration-check'||stalledRestore&&currentTool==='restore-copy'||mode==='backup_stalls'&&currentTool==='backup');
  if(short)record('timeout-armed');
  // Accelerate the finalization and hard cleanup watchdogs for a stalled
  // journal reader, leaving every callback and absolute check in place.
  const journalStall=mode==='journal_stalls'&&ms<=releaseBudget.cleanupMs;
  const cleanupStall=mode==='cleanup_stalls'&&ms<=releaseBudget.cleanupMs;
  const lingeringExit=mode==='lingering_handle'&&ms<=releaseBudget.verifyCleanupMs;
  return realSetTimeout(()=>{if(short)record('timeout-fired');callback();},short||journalStall||cleanupStall||lingeringExit||stalledRestore&&ms===5000?5:ms);
 },
 clearTimeout(timer){realClearTimeout(timer);},
 createDatabase(url){
  if(url===process.env.DATABASE_URL){record('source-pool');return source;}
  if(url===process.env.KINGDOM_RESTORE_DATABASE_URL){if(request.mode==='logical')return block();record('restore-pool');if(mode==='pool_failure')return fail();return restore;}
  const expected=new URL(process.env.KINGDOM_RESTORE_DATABASE_URL);expected.pathname='/'+request.copy;
  if(url===expected.href){record('copy-pool');return copy;}
  return block();
 },
 async assertErasureFence(db,options){
  record('erasure-fence');assert.equal(db,copy);
  assert.deepEqual(options,{required:true,publicKey:process.env.KINGDOM_ERASURE_VERIFY_KEY,journalUrl:process.env.KINGDOM_ERASURE_JOURNAL_URL,
   journalToken:process.env.KINGDOM_ERASURE_JOURNAL_READ_TOKEN,journalScope:process.env.KINGDOM_ERASURE_SCOPE_DIGEST});
  if(mode==='journal_stalls')return new Promise(()=>{});
  return block();
 },
 async assertGraveyardFence(db,options){record('world-population-fence');assert.equal(db,copy);assert.deepEqual(options,{publicKey:process.env.KINGDOM_GRAVEYARD_VERIFY_KEY});if(mode==='world_copy_failure')return fail();},
 readFile:block,writeFile:block,
 async mkdtemp(){record('temporary-directory');if(mode==='directory_failure')return fail();return temporary;},
 async statfs(path,options){
  assert.equal(path,temporary);assert.deepEqual(options,{bigint:true});
  const stage=storageChecks++;
  const check=['storage-check','encryption-space-check','download-space-check','decryption-space-check','restore-space-check'][stage];
  if(!check)return block();
  record(check);
  if(mode==='space_query_failure')return fail();
  if(mode==='invalid_block_size')return {bavail:1000000000n,bsize:0n};
  // Source cap 2,000,000, age cap 2,066,048, key cap 4,096.
  const planned=[4070144n,269712n,400500n,200000n,0n][stage];
  const reserve=134217728n;
  const lateFailure=['','encryption_space_lost','download_space_lost','decryption_space_lost','restore_space_lost'][stage];
  if(mode===lateFailure)return {bavail:reserve+planned,bsize:1n};
  if(stage===0){
   if(mode.startsWith('logical_large_')){
    const available={logical_large_ceiling:12000000000n,logical_large_scratch:8000000000n,logical_large_low:7000000000n}[mode];
    return {bavail:available/4096n,bsize:4096n};
   }
   if(['below_rounded_limit','exact_rounded_limit','above_rounded_limit'].includes(mode)){
    // 2,002,944 + 2,068,480 + 4,096, before reserve.
    const limit=33763n;
    const avail=mode==='below_rounded_limit'?limit-1n:mode==='exact_rounded_limit'?limit:limit+1n;
    return {bavail:avail,bsize:4096n};
   }
   if(mode==='insufficient_space')return {bavail:reserve+planned-1n,bsize:1n};
   if(mode==='exact_space_limit')return {bavail:reserve+planned,bsize:1n};
  }
  return {bavail:mode==='one_byte_above_limit'?reserve+planned+1n:1000000000n,bsize:1n};
 },
 async rm(path,options){
  record('temporary-cleanup');assert.equal(path,temporary);assert.deepEqual(options,{recursive:true,force:true});
  if(mode==='cleanup_failure')return fail();
  if(mode==='cleanup_stalls')return new Promise(()=>{});
 },
 async unlink(path){
  const event={
   [temporary+'/realm.dump']:'remove-plaintext',
   [temporary+'/realm.dump.age']:'remove-ciphertext',
   [temporary+'/downloaded.dump.age']:'remove-downloaded-ciphertext',
   [temporary+'/restored.dump']:'remove-restored-plaintext'
  }[path];
  if(!event)return block();
  record(event);
  if(mode===event)return fail();
 },
 async fileDigest(path){
  if(path===temporary+'/realm.dump.age'){
   record('cipher-digest');
   if(preparationTiming)clock+=preparationTiming.beforeUploadMs;
   return mode==='oversized_ciphertext'?{...cipher,bytes:265617}:cipher;
  }
  if(path===temporary+'/realm.dump'){record('plain-digest');return mode==='oversized_dump'?{...plain,bytes:2000001}:plain;}
  if(path===temporary+'/restored.dump'){
   record('restored-digest');
   return mode==='readback_digest_mismatch'?{...plain,sha256:'f'.repeat(64)}:plain;
  }
  return block();
 },
 async putFile(url,path,options){
  assert.notEqual(request.mode,'logical');
  assert.equal(url,request.urls.backupPut);assert.equal(path,temporary+'/realm.dump.age');
  assert.ok(options.signal instanceof AbortSignal);
  if(options.verifyExisting){
   record('conditional-upload');
   if(preparationTiming)clock+=preparationTiming.conditionalMs;
  }else{
   record('encrypted-upload');
   if(preparationTiming)clock+=preparationTiming.uploadMs;
   if(mode==='encrypted_upload_failure')return fail();
  }
 },
 async putLogicalFile(url,path,{signal}){
  assert.equal(request.mode,'logical');assert.equal(url,request.urls.backupPut);assert.equal(path,temporary+'/realm.dump.age');
  assert.ok(signal instanceof AbortSignal);record('encrypted-upload');
 },
 async confirmLogicalDuplicate(url,{signal,onStatus}){
  assert.equal(request.mode,'logical');assert.equal(url,request.urls.backupPut);
  assert.ok(signal instanceof AbortSignal);assert.equal(typeof onStatus,'function');record('conditional-duplicate');
  if(mode==='logical_conditional_rejected')return fail();
  onStatus(412);
  return 412;
 },
 async getFile(url,path,expected){
  record('encrypted-download');assert.equal(url,request.urls.backupGet);
  assert.equal(path,temporary+'/downloaded.dump.age');assert.deepEqual(expected,cipher);
  if(preparationTiming)clock+=preparationTiming.downloadMs;
 },
 async captureCopyIdentity(client,q,report){
  record('registration-identity');assert.deepEqual(q,request);assert.equal(report.restoredCopy.passed,true);
  if(mode==='registration_identity_failure')return fail();
  return {oid:'12345',owner:'postgres',maintenanceDatabase:'railway',clusterDigest:report.restoreClusterDigest};
 },
 async registerVerifiedCopy(manifest){
  record('registration-write');assert.equal(manifest.report.verifiedCopyIdentity.oid,'12345');
  if(mode==='registration_failure')return fail();
 },
 async putReport(url,report){
  record('report-upload');assert.equal(url,request.urls.reportPut);checkJobReport(report,request);assert.equal(Object.hasOwn(report,'urls'),false);
  if(mode==='report_failure')return fail();
  if(mode==='lingering_handle')realSetTimeout(()=>{},10000);
 },
 spawn(executable,args,options){
  let cap;
  if(executable==='/usr/bin/prlimit'){
   assert.equal(args[1],'--');
   [,,executable]=args;
   cap=args[0];
   args=args.slice(3);
   if(mode==='file_limiter_missing'){record('file-limiter-unavailable');throw new Error('ENOENT');}
  }
  const upgrade=executable===process.execPath&&args[0]==='deployment/check-upgrade.mjs';
  const restoring=executable==='pg_restore'&&args[0]!=='--list';
  currentTool=upgrade?'copy-migration-check':restoring?'restore-copy':executable==='pg_dump'?'backup':'other';
  let output='',failed=false;
  const expectedCap=executable==='pg_dump'?({logical_large_ceiling:4948726256,logical_large_scratch:3932372992}[mode]??2000000):
   executable==='age-keygen'&&args[0]==='-o'?4096:
   executable==='age'?args[0]==='--encrypt'?265616:200000:undefined;
  assert.equal(cap,expectedCap===undefined?undefined:'--fsize='+expectedCap+':'+expectedCap);
  if(executable==='pg_dump'){
   record('backup');failed=mode==='backup_failure';assert.equal(options.env.PGOPTIONS,'-c default_transaction_read_only=on -c statement_timeout=600000');
   assert.equal(options.env.PGHOST,request.sourceHost);assert.equal(options.env.PGDATABASE,request.sourceDatabase);
   assert.deepEqual(args,['--format=custom','--compress=zstd:level=3','--no-owner','--no-acl','--lock-wait-timeout=15000','--file='+temporary+'/realm.dump',
    ...(request.mode==='logical'?['--snapshot='+snapshot]:[])]);
  }else if(executable==='pg_restore'&&args[0]==='--list'){
   assert.equal(args.length,2);assert.ok([temporary+'/realm.dump',temporary+'/restored.dump'].includes(args[1]));record('archive-list');
   if(request.mode==='logical'){
    const tables=['accounts','sessions','battles','land_partial_settlements','economy_entries'];
    if(mode==='logical_missing_account_data')tables.shift();
    output='; Compression: zstd\n'+tables.map(table=>'1; 0 123 TABLE DATA public '+table+' postgres\n').join('');
   }
  }else if(executable==='age-keygen'){
   record(args[0]==='-o'?'ephemeral-key':'ephemeral-recipient');if(args[0]==='-y')output='age1'+'b'.repeat(58);
  }else if(executable==='age'){record(args[0]==='--encrypt'?'encrypt':'decrypt');
  }else if(executable==='createdb'){
   record('create-copy');assert.equal(options.env.PGHOST,request.restoreHost);assert.deepEqual(args,['--maintenance-db=railway','--',request.copy]);
  }else if(executable==='pg_restore'){
   record('restore-copy');assert.equal(options.env.PGHOST,request.restoreHost);
   assert.deepEqual(args,['--single-transaction','--exit-on-error','--no-owner','--no-acl','--dbname='+request.copy,temporary+'/restored.dump']);
  }else if(executable===process.execPath&&args[0]==='deployment/check-upgrade.mjs'){
   record('copy-migration-check');assert.equal(options.env.KINGDOM_RESTORE_TEST_DATABASE,request.copy);
   if(['migration_failure','migration_progress_failure','migration_table_progress_failure'].includes(mode))failed=true;
   if(mode==='migration_spawn_throw')return fail();
   output=JSON.stringify({passed:mode!=='invalid_migration_report',accounts:452,bots:450,existingTablesVerified:64,migrationReplay:'unchanged',liveDatabaseConnected:false,restoredDatabase:request.copy,restoredHost:request.restoreHost,sha256:'3'.repeat(64)});
  }else return block();
  assert.equal(options.env.KINGDOM_COPY_REGISTRATION_DATABASE_URL,undefined,'Registrar credentials must not enter backup/migration subprocesses');
  assert.equal(options.timeout,undefined,'The worker owns and diagnoses the termination timer');
  assert.equal(options.detached,process.platform==='linux');
  if(upgrade)expectedToolTimer=phaseWatchdogMs;
  else if(restoring)expectedToolTimer=phaseWatchdogMs-(recoveryTiming?.restoreSetupMs??0);
  else expectedToolTimer=executable==='pg_dump'?backupDumpWindowMs-(dumpTiming?.startMs??0):600000;
  const task=new EventEmitter();task.stdout=new PassThrough();task.stderr=new PassThrough();task.stdin=new PassThrough();
  task.kill=signal=>{
   if(restoring&&stalledRestore){
    assert.ok(['SIGTERM','SIGKILL'].includes(signal));record('kill-'+signal);
    if(signal==='SIGKILL')task.emit('close',null,signal);
    return true;
   }
   assert.equal(signal,'SIGTERM');
   if(upgrade&&['migration_timeout','migration_output_limit_zero','migration_output_limit_signal'].includes(mode))record('kill-SIGTERM');
   task.emit('close',upgrade&&mode==='migration_output_limit_zero'?0:null,upgrade&&mode==='migration_output_limit_zero'?null:signal);return true;
  };
  queueMicrotask(()=>{
   if(upgrade&&mode==='migration_timeout'||restoring&&stalledRestore||currentTool==='backup'&&mode==='backup_stalls')return;
   if((mode==='dump_hits_limit'&&currentTool==='backup')||(mode==='decrypt_hits_limit'&&executable==='age'&&args[0]==='--decrypt')){
    task.stdout.end();task.stderr.end(secret);task.emit('close',null,'SIGXFSZ');return;
   }
   if(upgrade&&mode==='migration_spawn_event_error'){task.emit('error',new Error(secret));task.stderr.end(secret);task.emit('close',-2,null);return;}
   if(upgrade&&['migration_signal','migration_unknown_signal'].includes(mode)){
    task.stdout.end(output);task.stderr.end(secret);task.emit('close',null,mode==='migration_signal'?'SIGKILL':secret);return;
   }
   if(mode==='backup_progress_spoof'&&!upgrade)for(const line of progressLines)task.stderr.write(line);
   if(upgrade&&['migration_progress_valid','migration_progress_spoof','migration_progress_failure','migration_table_progress','migration_table_progress_failure'].includes(mode)){
    if(mode==='migration_progress_spoof'){
     for(const record of [null,[],{phase:'private-'+secret,event:'start',elapsed_ms:0},
      {phase:'population',event:'start',elapsed_ms:0,secret},
      {phase:'population',event:'start',elapsed_ms:-1},
      {phase:'population',event:'start',elapsed_ms:.5},
      {phase:'population',event:'start',elapsed_ms:releaseBudget.checkerMaxMs+1},
      {phase:'population',event:'private-'+secret,elapsed_ms:0},
      {phase:'replay-compare',event:'complete',elapsed_ms:0}])task.stderr.write('UPGRADE_PROGRESS: '+JSON.stringify(record)+'\n');
     task.stderr.write('UPGRADE_PROGRESS: '+secret.repeat(30)+'\n');
     task.stderr.write('provider '+progressLines[0]);
    }
    if(mode==='migration_table_progress')task.stderr.write('UPGRADE_TABLE: '+JSON.stringify({phase:'snapshot-before',table:'battles',rows:1,duration_ms:0,elapsed_ms:0})+'\n');
    const limit=['migration_progress_failure','migration_table_progress_failure'].includes(mode)?3:progressLines.length;
    for(let n=0;n<limit;n++){
     if(mode==='migration_progress_spoof'){
      // Chunked lines, duplicate events and backwards elapsed values are all bounded.
      const line=progressLines[n];task.stderr.write(line.slice(0,11));task.stderr.write(line.slice(11));
      task.stderr.write(line);if(n===1)task.stderr.write('UPGRADE_PROGRESS: '+JSON.stringify({phase:'snapshot-before',event:'start',elapsed_ms:0})+'\n');
     }else task.stderr.write(progressLines[n]);
     if(mode.startsWith('migration_table_progress')&&n%2===0&&['snapshot-before','snapshot-after','snapshot-replay'].includes(phases[n/2])){
      const event={phase:phases[n/2],table:'battles',rows:1002,duration_ms:1,elapsed_ms:n};
      for(const invalid of [null,[],{...event,secret},{...event,table:secret},{...event,rows:-1},{...event,rows:.5},{...event,elapsed_ms:releaseBudget.checkerMaxMs+1},{...event,duration_ms:n+1},{...event,phase:'migrate'}])task.stderr.write('UPGRADE_TABLE: '+JSON.stringify(invalid)+'\n');
      const line='UPGRADE_TABLE: '+JSON.stringify(event)+'\n';task.stderr.write(line.slice(0,13));task.stderr.write(line.slice(13));task.stderr.write(line);
      task.stderr.write('UPGRADE_TABLE: '+secret.repeat(30)+'\n');
     }
    }
    if(mode==='migration_progress_spoof')task.stderr.write(progressLines.join(''));
   }
   if(upgrade&&mode==='migration_output_at_limit')output=output.padEnd(1000000,' ');
   if(upgrade&&['migration_output_limit_zero','migration_output_limit_signal'].includes(mode))output='x'.repeat(1000001);
   if(recoveryTiming){
    if(executable==='pg_restore'&&args[0]==='--list'&&args[1]===temporary+'/restored.dump')clock+=recoveryTiming.prepareMs;
    if(executable==='createdb')clock+=recoveryTiming.restoreSetupMs??0;
    if(restoring)clock+=recoveryTiming.restoreMs-(recoveryTiming.restoreSetupMs??0);
    if(upgrade)clock+=recoveryTiming.checkerMs??0;
   }
   if(currentTool==='backup'&&dumpTiming?.finishAtMs!==undefined)clock=issuedAt+dumpTiming.finishAtMs;
   task.stdout.end(failed?secret:output);task.stderr.end(secret);task.emit('close',failed?1:0,null);
  });
  return task;
 }
};
globalThis.releaseWorkerFixture=fixture;
const mocks={
 'node:timers':'export const setTimeout=(...args)=>globalThis.releaseWorkerFixture.setTimeout(...args); export const clearTimeout=(...args)=>globalThis.releaseWorkerFixture.clearTimeout(...args);',
 'node:child_process':'export const spawn=(...args)=>globalThis.releaseWorkerFixture.spawn(...args);',
 'node:fs/promises':['mkdtemp','readFile','writeFile','rm','statfs','unlink'].map(name=>'export const '+name+'=(...args)=>globalThis.releaseWorkerFixture.'+name+'(...args);').join('\n'),
 '../../dist/privacy/erasure.js':'export const assertErasureFence=(...args)=>globalThis.releaseWorkerFixture.assertErasureFence(...args);',
 '../../dist/privacy/graveyard.js':'export const assertGraveyardFence=(...args)=>globalThis.releaseWorkerFixture.assertGraveyardFence(...args);',
 '../../dist/db.js':'export const createDatabase=(...args)=>globalThis.releaseWorkerFixture.createDatabase(...args);',
 // This historical 450-bot fixture has no installed cohort. The real 900
 // provenance SQL is exercised separately against disposable PostgreSQL.
 '../../dist/expansion-population.js':'export const populationEvidence=async()=>null;',
 './candidate.mjs':"export const candidateDigest=async()=>(process.env.FIXTURE_MODE==='bad_candidate'?'e':'d').repeat(64);",
 './retention/observation.mjs':['captureCopyIdentity','registerVerifiedCopy'].map(name=>'export const '+name+'=(...args)=>globalThis.releaseWorkerFixture.'+name+'(...args);').join('\n'),
 './transfer.mjs':['fileDigest','putFile','putLogicalFile','confirmLogicalDuplicate','getFile','putReport'].map(name=>'export const '+name+'=(...args)=>globalThis.releaseWorkerFixture.'+name+'(...args);').join('\n')
};
const sources=new Map(Object.entries(mocks).map(([name,source])=>['worker-fixture:'+encodeURIComponent(name),source]));
registerHooks({
 resolve(specifier,context,next){
  if(context.parentURL===process.env.FIXTURE_WORKER_URL&&Object.hasOwn(mocks,specifier))return {url:'worker-fixture:'+encodeURIComponent(specifier),shortCircuit:true};
  return next(specifier,context);
 },
 load(url,context,next){if(sources.has(url))return {format:'module',source:sources.get(url),shortCircuit:true};return next(url,context);}
});
