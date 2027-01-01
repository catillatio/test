import {prepareRecoveryFunctionPrivileges} from '../../dist/application-privileges.js';
import {assertGraveyardFence} from '../../dist/privacy/graveyard.js';
import {assertErasureFence} from '../../dist/privacy/erasure.js';
import {expansionLock} from '../../dist/expansion-contract.js';
import {populationEvidence} from '../../dist/expansion-population.js';
import {checkPopulationEvidence} from './protocol.mjs';
// A private, single-use Railway start command, not an HTTP/SSH endpoint.
// Only PostgreSQL backups leave this service, encrypted to the owner plus an
// ephemeral restore key. No S3 credentials or owner private key enter the job.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,writeFile,rm,statfs,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {setTimeout,clearTimeout} from 'node:timers';
import {createDatabase} from '../../dist/db.js';
import {validateDeploymentEnvironment} from '../environment.mjs';
import {candidateDigest} from './candidate.mjs';
import {backupDumpWindowMs,protocol,checkRequest,checkWorkerEnvironment,checkJobReport,logicalCiphertextLimitBytes,releaseBudget,reportDeadline,restoreWindowMs} from './protocol.mjs';
import {fileDigest,putFile,putLogicalFile,confirmLogicalDuplicate,getFile,putReport} from './transfer.mjs';
import {captureCopyIdentity,registerVerifiedCopy} from './retention/observation.mjs';
import {readRehearsalEpoch,readRehearsalState,readRehearsalCopy,reconcileRehearsalCopy} from './rehearsal-state.mjs';
let gate='configuration';

const scratchReserveBytes=128n*1024n*1024n;
const identityLimitBytes=4096n;
// age v1 STREAM adds a 16-byte tag per 64 KiB chunk. Budget an extra
// chunk and a 64 KiB header allowance. RLIMIT_FSIZE enforces the result
// even if a later age build needs a different amount of overhead.
const ciphertextLimit=plainBytes=>plainBytes+((plainBytes+65535n)/65536n+1n)*16n+65536n;
function fitsScratch({bavail,bsize},...newFiles){
 assert.ok(bavail>=0n&&bsize>0n,'Invalid temporary filesystem capacity.');
 const allocation=newFiles.reduce((sum,bytes)=>sum+(bytes+bsize-1n)/bsize*bsize,0n);
 return bavail*bsize>scratchReserveBytes+allocation;
}
async function requireScratch(folder,...newFiles){
 assert.ok(fitsScratch(await statfs(folder,{bigint:true}),...newFiles),'Insufficient temporary verification space.');
}
async function logicalDumpLimit(folder,sourceBytes){
 // Solve for the largest enforceable file given the actual volume, including
 // both live files, age framing, identity, block rounding and untouched reserve.
 const capacity=await statfs(folder,{bigint:true});
 const ceiling=BigInt(logicalCiphertextLimitBytes);
 let low=0n,high=sourceBytes<ceiling?sourceBytes:ceiling;
 while(low<high){
  const plain=(low+high+1n)/2n,cipher=ciphertextLimit(plain);
  if(cipher<=ceiling&&fitsScratch(capacity,plain,cipher,identityLimitBytes))low=plain;
  else high=plain-1n;
 }
 // Run 53055185459 hit this limit without finishing. Require at least
 // 25% room above that lower bound, or room for the entire smaller source.
 const floor=2_948_951_424n*5n/4n;
 assert.ok(low>=(sourceBytes<floor?sourceBytes:floor),'Insufficient logical archive growth headroom.');
 console.log('LOGICAL_ARCHIVE_LIMIT: plaintext='+low+' encrypted='+ciphertextLimit(low));
 return low;
}

function startWorkerBudget(request){
 // Keep separate allowances for cleanup, report publication and receipt.
 const exitAt=reportDeadline(request)-releaseBudget.receiptMs;
 const backup=request.mode!=='verify';
 const cleanupMs=backup?releaseBudget.cleanupMs:releaseBudget.verifyCleanupMs;
 const cleanupEndsAt=exitAt-(backup?releaseBudget.reportMs:0);
 const workEndsAt=cleanupEndsAt-cleanupMs;
 const abort=new AbortController();
 let phaseEndsAt=workEndsAt,phaseTimer,exitTimer,armedExitAt=Infinity;
 const forceExit=()=>{console.error('PRIVATE_VERIFICATION_DEADLINE: STOP');process.exit(1);};
 const clearExit=()=>{clearTimeout(exitTimer);armedExitAt=Infinity;};
 const armExit=at=>{
  if(at>=armedExitAt)return;
  clearExit();
  armedExitAt=at;
  exitTimer=setTimeout(forceExit,Math.max(0,at-Date.now()));
 };
 const expire=()=>{
  if(abort.signal.aborted)return;
  armExit(Math.min(exitAt,Date.now()+cleanupMs));
  abort.abort(new Error('Private verification deadline reached.'));
 };
 const workTimer=setTimeout(expire,Math.max(0,workEndsAt-Date.now()));
 const check=()=>{if(Date.now()>=phaseEndsAt)expire();abort.signal.throwIfAborted();};
 return {
  signal:abort.signal,check,workEndsAt,
  remainingMs:()=>Math.max(0,phaseEndsAt-Date.now()),
  phase(ms,{start=Date.now(),reserveMs=0}={}){
   check();
   clearTimeout(phaseTimer);
   phaseEndsAt=Math.min(workEndsAt-reserveMs,start+ms);
   check();
   const remaining=Math.max(0,phaseEndsAt-Date.now());
   phaseTimer=setTimeout(expire,remaining);
   return remaining;
  },
  cleanup(){
   if(Date.now()>=phaseEndsAt)expire();
   clearTimeout(workTimer);clearTimeout(phaseTimer);
   phaseEndsAt=Math.min(cleanupEndsAt,Date.now()+cleanupMs);
   armExit(phaseEndsAt);
  },
  report(){
   // Only successful, timely cleanup can replace its hard stop with the
   // remaining report phase. An earlier abort remains fatal.
   check();
   clearExit();
   phaseEndsAt=Math.min(exitAt,Date.now()+releaseBudget.reportMs);
   phaseTimer=setTimeout(expire,Math.max(0,phaseEndsAt-Date.now()));
   armExit(phaseEndsAt);
  },
  close(){
   clearTimeout(workTimer);clearTimeout(phaseTimer);
   // Let a fully closed worker exit normally. A leaked handle must not keep
   // the single-use container alive beyond its bounded shutdown period.
   armExit(Math.min(exitAt,Date.now()+releaseBudget.verifyCleanupMs));
   exitTimer.unref();
  }
 };
}

const recoveryPhases=new Set([
 'read-only-source-status','source-recovery-epoch','read-only-backup','logical-source-epoch-check','plaintext-archive-validation','backup-encryption','ciphertext-digest',
 'encrypted-export','conditional-write-enforcement','encrypted-download','encrypted-readback-verification',
 'isolated-restore','copy-migrations-and-preservation','reconciliation','recovery-cleanup',
 'verified-recovery-report','post-deployment-report'
]);
function recoveryPhaseTiming(request,budget){
 const issuedAt=Date.parse(request.createdAt);
 return async function timePhase(phase,operation){
  assert.ok(recoveryPhases.has(phase));
  const started=process.hrtime.bigint(),checkDeadline=phase!=='recovery-cleanup';
  const emit=(event,bytes)=>{
   try{
    console.log('PRIVATE_VERIFICATION_PHASE: '+JSON.stringify({
     phase,event,elapsed_ms:Number((process.hrtime.bigint()-started)/1000000n),
     request_elapsed_ms:Math.max(0,Date.now()-issuedAt),remaining_ms:budget.remainingMs(),
     deadline_reached:budget.signal.aborted,
     ...(Number.isSafeInteger(bytes)&&bytes>=0?{ciphertext_bytes:bytes}:{})
    }));
   }catch{/* Timing output cannot interrupt recovery or cleanup. */}
  };
  emit('start');
  try{
   // A failure or deadline still has to run the existing cleanup.
   if(checkDeadline)budget.check();
   const result=await operation();
   if(checkDeadline)budget.check();
   emit('complete',phase==='ciphertext-digest'?result.bytes:undefined);
   return result;
  }catch(error){
   emit('failure');
   throw error;
  }
 };
}

const toolGates=new Set(['read-only-backup','backup-encryption','encrypted-export-round-trip','isolated-restore','copy-migrations-and-preservation']);
const knownSignals=new Set(['SIGHUP','SIGINT','SIGQUIT','SIGILL','SIGTRAP','SIGABRT','SIGBUS','SIGFPE','SIGKILL','SIGSEGV','SIGPIPE','SIGTERM','SIGXCPU','SIGXFSZ','SIGSYS']);
const upgradePhases=['population','snapshot-before','migrate','snapshot-after','preservation-compare','migrate-replay','snapshot-replay','replay-compare'];
function execute(executable,args,{env=process.env,input,timeout=600000,progress=false,maxFileBytes,signal:budgetSignal}={}){
 return new Promise((resolve,reject)=>{
  budgetSignal?.throwIfAborted();
  env={...env};delete env.KINGDOM_COPY_REGISTRATION_DATABASE_URL;
  const started=process.hrtime.bigint(),toolGate=toolGates.has(gate)?gate:'verification-tool';
  const elapsed=()=>Number((process.hrtime.bigint()-started)/1000000n);
  const emit=details=>console.error('PRIVATE_VERIFICATION_TOOL: '+JSON.stringify({gate:toolGate,...details}));
  if(toolGate==='copy-migrations-and-preservation')emit({event:'start',elapsed_ms:0,timeout_ms:timeout});
  let child,timer,killTimer,output='',settled=false,firstFailure=null;
  const clear=()=>{
   settled=true;
   clearTimeout(timer);clearTimeout(killTimer);
   budgetSignal?.removeEventListener('abort',onAbort);
  };
  const finish=(category,code=null,signal=null)=>{
   if(settled)return;clear();
   emit({event:'failure',category:firstFailure??category,elapsed_ms:elapsed(),timeout_ms:timeout,
    exit_code:Number.isInteger(code)&&code>=0&&code<=255?code:null,signal:knownSignals.has(signal)?signal:null});
   output='';reject(new Error('Private verification tool failed.'));
  };
  try{
   const options={env,detached:process.platform==='linux',stdio:['pipe','pipe','pipe']};
   child=maxFileBytes===undefined?spawn(executable,args,options):
    spawn('/usr/bin/prlimit',['--fsize='+maxFileBytes+':'+maxFileBytes,'--',executable,...args],options);
  }
  catch{finish('SPAWN_FAILURE');return;}
  timer=setTimeout(onAbort,timeout);
  budgetSignal?.addEventListener('abort',onAbort,{once:true});
  // Railway workers are Linux containers. Signal the entire isolated process
  // group, including any helper that leaves the direct child's stdio behind.
  const processGroup=process.platform==='linux'&&Number.isSafeInteger(child.pid)&&child.pid>0;
  const signalTool=signal=>{
   try{if(processGroup)process.kill(-child.pid,signal);else child.kill(signal);}
   catch(error){if(error?.code!=='ESRCH')console.error('PRIVATE_TOOL_TERMINATION: UNCONFIRMED');}
  };
  function onAbort(){stop('TIMEOUT');}
  function stop(category){
   if(settled||firstFailure)return;
   firstFailure=category;
   if(toolGate==='isolated-restore'&&executable==='pg_restore')console.error('PRIVATE_RESTORE_TERMINATION: REQUESTED');
   killTimer=setTimeout(()=>signalTool('SIGKILL'),5000);
   signalTool('SIGTERM');
  }
  let line='',discarding=false,nextProgress=0,lastProgress=-1;const seen=new Set(),seenTables=new Set();
  const acceptProgress=text=>{
   if(!progress||settled||firstFailure)return;
   if(text.startsWith('UPGRADE_TABLE: ')){
    try{
     const event=JSON.parse(text.slice('UPGRADE_TABLE: '.length));
     if(!event||Array.isArray(event)||Object.keys(event).sort().join(',')!=='duration_ms,elapsed_ms,phase,rows,table')return;
     if(!['snapshot-before','snapshot-after','snapshot-replay'].includes(event.phase)||nextProgress%2!==1||event.phase!==upgradePhases[Math.floor(nextProgress/2)])return;
     if(typeof event.table!=='string'||!/^[a-z_]{1,63}$/.test(event.table))return;
     if(![event.duration_ms,event.elapsed_ms,event.rows].every(Number.isSafeInteger)||event.rows<0||event.duration_ms<0||event.duration_ms>event.elapsed_ms||event.elapsed_ms<lastProgress||event.elapsed_ms>timeout)return;
     const key=event.phase+':'+event.table;if(seenTables.has(key)||seenTables.size>=4096)return;
     seenTables.add(key);lastProgress=event.elapsed_ms;
     console.error('UPGRADE_TABLE: '+JSON.stringify({phase:event.phase,table:event.table,rows:event.rows,duration_ms:event.duration_ms,elapsed_ms:event.elapsed_ms}));
    }catch{} // Only validated aggregate metadata leaves the private child.
    return;
   }
   if(!text.startsWith('UPGRADE_PROGRESS: '))return;
   try{
    const event=JSON.parse(text.slice('UPGRADE_PROGRESS: '.length));
    if(!event||Array.isArray(event)||Object.keys(event).sort().join(',')!=='elapsed_ms,event,phase')return;
    if(!Number.isSafeInteger(event.elapsed_ms)||event.elapsed_ms<0||event.elapsed_ms>timeout||event.elapsed_ms<lastProgress)return;
    if(!upgradePhases.includes(event.phase)||!['start','complete'].includes(event.event))return;
    const key=event.phase+':'+event.event;if(seen.has(key)||nextProgress>=upgradePhases.length*2)return;
    if(event.phase!==upgradePhases[Math.floor(nextProgress/2)]||event.event!==(nextProgress%2?'complete':'start'))return;
    seen.add(key);nextProgress++;lastProgress=event.elapsed_ms;
    console.error('UPGRADE_PROGRESS: '+JSON.stringify({phase:event.phase,event:event.event,elapsed_ms:event.elapsed_ms}));
   }catch{} // Raw errors, SQL and provider messages are always discarded.
  };
  child.stderr.on('data',chunk=>{
   if(!progress||settled||firstFailure)return;
   const parts=String(chunk).split('\n');
   for(let i=0;i<parts.length;i++){
    if(!discarding){if(line.length+parts[i].length>512){line='';discarding=true;}else line+=parts[i];}
    if(i<parts.length-1){if(!discarding)acceptProgress(line.replace(/\r$/,''));line='';discarding=false;}
   }
  });
  child.stdout.on('data',chunk=>{
   if(settled||firstFailure)return;
   const text=String(chunk);
   if(output.length+text.length>1000000){output='';stop('OUTPUT_LIMIT');return;}
   output+=text;
  });
  child.once('error',()=>finish('SPAWN_FAILURE'));
  child.once('close',(code,signal)=>{
   if(settled)return;
   if(budgetSignal?.aborted||elapsed()>=timeout)firstFailure??='TIMEOUT';
   // A descendant can outlive a direct child that respected SIGTERM.
   if(firstFailure&&processGroup)signalTool('SIGKILL');
   if(firstFailure||signal!=null||code!==0){finish(signal!=null?'SIGNAL':'EXIT_NONZERO',code,signal);return;}
   clear();resolve(output);
  });
  child.stdin.end(input);
 });
}
function pgEnvironment(target,readOnly=false){
 return {...process.env,PGHOST:target.url.hostname,PGPORT:'5432',PGDATABASE:target.name,
  PGUSER:decodeURIComponent(target.url.username),PGPASSWORD:decodeURIComponent(target.url.password),
  PGCONNECT_TIMEOUT:'15',PGOPTIONS:readOnly?'-c default_transaction_read_only=on -c statement_timeout=600000':''};
}
async function readStatus(url,logical){
 const db=createDatabase(url.href),client=await db.connect();
 try{
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  if(logical)await client.query("SET LOCAL statement_timeout='20s'; SET LOCAL transaction_timeout='30s'");
  const row=(await client.query(`SELECT (SELECT count(*)::int FROM accounts) AS accounts,
   (SELECT count(*)::int FROM development_bots) AS bots,
   (SELECT count(*)::int FROM development_bots WHERE active) AS active_bots,
   (SELECT max(name) FROM schema_migrations) AS "schemaHead",
   EXISTS(SELECT 1 FROM private_alpha_initializations WHERE id='railway-phase43-private-alpha-v1') AS initialized,
   pg_database_size(current_database())::text AS "sourceBytes",
   (SELECT system_identifier::text FROM pg_control_system()) AS "clusterId"`)).rows[0];
  const privacyInstalled=(await client.query("SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE name='054_account_erasure.sql') AS installed")).rows[0].installed;
  row.erasureRecorded=privacyInstalled&&(await client.query('SELECT EXISTS(SELECT 1 FROM account_erasures) AS recorded')).rows[0].recorded;
  row.worldRecorded=privacyInstalled&&(await client.query('SELECT EXISTS(SELECT 1 FROM abandoned_kingdoms) OR EXISTS(SELECT 1 FROM graveyard_operations) AS recorded')).rows[0].recorded;
  row.population=await populationEvidence(client);const bots=checkPopulationEvidence(row.population);assert.equal(row.bots,bots);assert.ok(row.accounts>=bots+1);assert.equal(row.initialized,true);
  return row;
 }finally{await client.query('ROLLBACK').catch(()=>{});client.release();await db.end();}
}
function checkLogicalArchiveList(listing){
 assert.match(listing,/^;\s+Compression: zstd$/m);
 for(const table of ['accounts','sessions','battles','land_partial_settlements','economy_entries']){
  assert.ok(listing.includes(' TABLE DATA public '+table+' '),'The backup does not list the required realm tables.');
 }
}
async function dumpLogicalSnapshot(source,request,dump){
 const db=createDatabase(source.url.href);
 let client;
 try{
  client=await db.connect();
  await client.query("SET statement_timeout='5s'");
  // Hold shared maintenance locks for the exact read-only snapshot. Ordinary
  // gameplay writers take the expansion lock in shared mode as well.
  const {rows:[locked]}=await client.query(`SELECT pg_catalog.pg_try_advisory_lock_shared($1) AS expansion,
   pg_catalog.pg_try_advisory_lock_shared(61824004) AS migration`,[expansionLock]);
  assert.ok(locked.expansion&&locked.migration,'Database maintenance is in progress.');
  const capturedAt=new Date(Date.now()).toISOString();
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await client.query("SET LOCAL idle_in_transaction_session_timeout='12min'; SET LOCAL search_path=public,pg_catalog; SET LOCAL TIME ZONE 'UTC'");
  const {rows:[{snapshot,cluster}]}=await client.query(`SELECT pg_catalog.pg_export_snapshot() AS snapshot,
   (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) AS cluster`);
  assert.match(snapshot,/^[0-9A-F]{8}-[0-9A-F]{8}-[0-9]+$/);
  assert.equal(createHash('sha256').update(cluster).digest('hex'),request.expectedSourceClusterDigest,'Source cluster changed during backup.');
  const sourceState=await readRehearsalEpoch(client);
  assert.equal(sourceState,request.expectedSourceState,'Live recovery epoch differs from the independently restored backup.');
  await dump(snapshot);
  return {sourceState,capturedAt};
 }finally{
  // Discard the session to release its snapshot and both maintenance locks,
  // including a failure after acquiring only one lock.
  try{client?.release(true);}finally{await db.end();}
 }
}
async function main(){
 process.umask(0o077);validateDeploymentEnvironment();
 assert.match(process.env.KINGDOM_RELEASE_JOB_REQUEST??'',/^[A-Za-z0-9_-]{1,30000}$/,'A private release request is required.');
 const request=checkRequest(JSON.parse(Buffer.from(process.env.KINGDOM_RELEASE_JOB_REQUEST,'base64url').toString('utf8')));
 const {source,restore}=checkWorkerEnvironment(process.env,request);
 const budget=startWorkerBudget(request);
 try{
  if(request.mode!=='verify')budget.phase(backupDumpWindowMs,{start:Date.parse(request.createdAt)});
  budget.check();
  await verifyRealm(request,source,restore,budget);
  budget.check();
 }finally{budget.close();}
}
async function cleanupRecovery(scratch,lock,folder,unfinishedCopy){
 try{
  const cleanup=await Promise.allSettled([
   folder?rm(folder,{recursive:true,force:true}):undefined,
   unfinishedCopy?confirmRestoreStopped(lock,unfinishedCopy):undefined
  ]);
  for(const result of cleanup)if(result.status==='rejected')throw result.reason;
 }finally{
  try{
   if(lock)try{await lock.query('SELECT pg_advisory_unlock(61824087)');}finally{lock.release();}
  }finally{await scratch?.end();}
 }
}
async function confirmRestoreStopped(lock,copy){
 try{
  const {rows}=await lock.query('SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_stat_activity WHERE datname=$1) AS active',[copy]);
  assert.equal(rows[0]?.active,false,'A session remains active on the unfinished restore copy.');
  console.error('PRIVATE_RESTORE_TERMINATION: CONFIRMED');
 }catch(error){
  console.error('PRIVATE_RESTORE_TERMINATION: UNCONFIRMED');
  throw error;
 }
}
async function verifyRealm(request,source,restore,budget){
 const signal=budget.signal,timePhase=recoveryPhaseTiming(request,budget);
 const tool=(executable,args,options)=>execute(executable,args,{...options,signal});
 gate='candidate-fingerprint';assert.equal(await candidateDigest(),request.candidateDigest,'The private job is not the checked candidate.');
 gate='read-only-source-status';
 const logical=request.mode==='logical';
 const sourceStatus=await timePhase(gate,()=>readStatus(source.url,logical));
 assert.ok(!sourceStatus.erasureRecorded||process.env.KINGDOM_ERASURE_RECONCILIATION_REQUIRED==='1','Erasure restore guard must remain enabled.');
 assert.ok(!sourceStatus.worldRecorded||process.env.KINGDOM_GRAVEYARD_VERIFY_KEY,'Independent population verification key must remain configured.');
 const sourceClusterDigest=createHash('sha256').update(sourceStatus.clusterId).digest('hex');
 const report={...Object.fromEntries(['jobId','mode','sha','candidateDigest','projectId','environmentId','gameServiceId','workerServiceId','sourceHost','sourceDatabase','restoreHost','copy'].map(key=>[key,request[key]])),
  protocol,passed:true,workerDeploymentId:process.env.RAILWAY_DEPLOYMENT_ID,sourceClusterDigest,accounts:sourceStatus.accounts,bots:sourceStatus.bots,population:sourceStatus.population};
 if(request.mode==='verify'){
  Object.assign(report,{schemaHead:sourceStatus.schemaHead,active_bots:sourceStatus.active_bots,initialized:sourceStatus.initialized});
  gate='post-deployment-report';
  await timePhase(gate,async()=>{checkJobReport(report,request);await putReport(request.urls.reportPut,report,{signal});});
  return;
 }
 if(logical)assert.equal(sourceClusterDigest,request.expectedSourceClusterDigest,'Live cluster differs from the independently restored backup.');
 const readSourceState=async()=>{
  const db=createDatabase(source.url.href);
  try{return await readRehearsalState(db);}finally{await db.end();}
 };
 const sourceState=request.reusable===true?await timePhase('source-recovery-epoch',readSourceState):undefined;
 // All administrative operations below target the independent verification
 // cluster. The original PostgreSQL receives read-only queries and pg_dump.
 gate='independent-verification-database-connection';budget.check();const scratch=logical?undefined:createDatabase(restore.url.href);
 let lock,folder,unfinishedCopy,registrationReady=false;
 try{
  if(scratch)lock=await scratch.connect();
  gate=logical?'logical-working-directory':'independent-verification-working-directory';folder=await mkdtemp(join(tmpdir(),'kingdom-release-'));
  if(lock){
   gate='independent-verification-cluster-identity';
   const cluster=(await lock.query('SELECT system_identifier::text AS id FROM pg_control_system()')).rows[0].id;
   report.restoreClusterDigest=createHash('sha256').update(cluster).digest('hex');
   assert.notEqual(report.restoreClusterDigest,sourceClusterDigest,'The verification cluster must be independent.');
   gate='independent-verification-advisory-lock';
   const locked=(await lock.query('SELECT pg_try_advisory_lock(61824087) AS acquired')).rows[0].acquired;
   assert.equal(locked,true,'Another private verification job is running.');
   gate='independent-verification-copy-absence';
   assert.equal((await lock.query('SELECT count(*)::int AS n FROM pg_database WHERE datname=$1',[request.copy])).rows[0].n,0,'A verification database already exists; never overwrite it.');
  }
  gate=logical?'logical-storage-capacity':'independent-verification-storage-capacity';
  // Source size chooses a ceiling for this compressed dump, not an estimate
  // of its size. The kernel refuses writes beyond the ceiling.
  const sourceBytes=BigInt(sourceStatus.sourceBytes);
  assert.ok(sourceBytes>100000n&&sourceBytes<=BigInt(Number.MAX_SAFE_INTEGER),'Invalid source size for temporary verification.');
  const dumpLimit=logical?await logicalDumpLimit(folder,sourceBytes):sourceBytes;
  if(!logical)await requireScratch(folder,dumpLimit,ciphertextLimit(dumpLimit),identityLimitBytes);
  const dump=join(folder,'realm.dump'),encrypted=join(folder,'realm.dump.age'),downloaded=join(folder,'downloaded.dump.age'),restored=join(folder,'restored.dump'),identity=join(folder,'restore.agekey');
  gate='read-only-backup';
  const dumpArchive=snapshot=>{
   const timeout=Math.min(backupDumpWindowMs,budget.remainingMs());
   assert.ok(timeout>0,'No dump time remains before the verified export reserve.');
   return tool('pg_dump',['--format=custom','--compress=zstd:level=3','--no-owner','--no-acl','--lock-wait-timeout=15000','--file='+dump,
    ...(snapshot?['--snapshot='+snapshot]:[])],{
    env:pgEnvironment(source,true),timeout,maxFileBytes:dumpLimit
   });
  };
  if(logical)report.logical=await timePhase(gate,()=>dumpLogicalSnapshot(source,request,dumpArchive));
  else await timePhase(gate,dumpArchive);
  const issuedAt=Date.parse(request.createdAt);
  if(logical){
   gate='logical-source-epoch-check';
   await timePhase(gate,async()=>assert.equal(await readSourceState(),report.logical.sourceState,'Live recovery epoch changed during backup.'));
   gate='read-only-backup';
  }
  budget.phase(releaseBudget.preparationMs,{start:issuedAt});
  const plain=await timePhase('plaintext-archive-validation',async()=>{
   const listing=await tool('pg_restore',['--list',dump]);
   if(logical)checkLogicalArchiveList(listing);
   const archive=await fileDigest(dump,{signal});
   assert.ok(Number.isSafeInteger(archive.bytes)&&archive.bytes>100000&&BigInt(archive.bytes)<=dumpLimit);
   return archive;
  });
  const plainBytes=BigInt(plain.bytes),cipherLimit=ciphertextLimit(plainBytes);
  if(logical)assert.ok(cipherLimit<=BigInt(logicalCiphertextLimitBytes),'Logical encryption cannot exceed its cost envelope.');
  gate='backup-encryption';
  await timePhase(gate,async()=>{
   await requireScratch(folder,cipherLimit,identityLimitBytes);
   await tool('age-keygen',['-o',identity],{maxFileBytes:identityLimitBytes});
   const ephemeral=(await tool('age-keygen',['-y',identity])).trim();
   await tool('age',['--encrypt','--recipient',request.backupRecipient,'--recipient',ephemeral,'--output',encrypted,dump],{maxFileBytes:cipherLimit});
   // The original archive's size and digest are held independently for readback.
   await unlink(dump);
  });
  gate='encrypted-export';
  const cipher=await timePhase('ciphertext-digest',async()=>{
   const archive=await fileDigest(encrypted,{signal});
   assert.ok(Number.isSafeInteger(archive.bytes)&&archive.bytes>100000&&BigInt(archive.bytes)<=cipherLimit);
   return archive;
  });
  await timePhase(gate,()=>logical?putLogicalFile(request.urls.backupPut,encrypted,{signal}):putFile(request.urls.backupPut,encrypted,{signal}));
  // Exercise exact-object precondition enforcement. Existing full rehearsals
  // re-send the identical ciphertext. The logical path completes one signed
  // one-byte duplicate on the current job's temporary key, then checks the
  // original ciphertext and plaintext independently before writing evidence.
  gate='conditional-write-enforcement';
  await timePhase(gate,async()=>{
   if(logical)await confirmLogicalDuplicate(request.urls.backupPut,{signal,
    onStatus:status=>console.log('PRIVATE_LOGICAL_PRECONDITION: '+(status===null?'HTTP_OTHER':'HTTP_'+status))});
   else await putFile(request.urls.backupPut,encrypted,{verifyExisting:true,signal});
   await unlink(encrypted);
  });
  gate='encrypted-export-round-trip';
  await timePhase('encrypted-download',async()=>{
   await requireScratch(folder,BigInt(cipher.bytes),plainBytes);
   await getFile(request.urls.backupGet,downloaded,cipher,{signal});
  });
  await timePhase('encrypted-readback-verification',async()=>{
   await requireScratch(folder,plainBytes);
   await tool('age',['--decrypt','--identity',identity,'--output',restored,downloaded],{maxFileBytes:plainBytes});
   assert.deepEqual(await fileDigest(restored,{signal}),plain,'The exported encrypted recovery object cannot restore the original archive.');
   const listing=await tool('pg_restore',['--list',restored]);
   if(logical)checkLogicalArchiveList(listing);
   await unlink(downloaded);
   if(logical)await unlink(restored);
  });
  report.backup={sha256:plain.sha256,bytes:plain.bytes,encryptedSha256:cipher.sha256,encryptedBytes:cipher.bytes,recipient:request.backupRecipient,conditionalWriteVerified:true,exportRoundTripVerified:true};
  if(!logical){
   gate='isolated-restore';
   const restoreStart=Date.now();
   // Lend spare preparation time only after reserving the full checker window.
   // Short requests are still clamped to the shared deadline.
   const restoreWindow=restoreWindowMs(issuedAt,restoreStart,budget.workEndsAt);
   budget.phase(restoreWindow,{start:restoreStart,reserveMs:releaseBudget.checkerMaxMs+releaseBudget.reconciliationMs});
   await timePhase(gate,async()=>{
    await requireScratch(folder);
    await tool('createdb',['--maintenance-db='+restore.name,'--',request.copy],{env:pgEnvironment(restore)});
    budget.check();
    const restoreCopyUrl=new URL(restore.url);restoreCopyUrl.pathname='/'+request.copy;
    const restoreCopyDb=createDatabase(restoreCopyUrl.href);
    try{await prepareRecoveryFunctionPrivileges(restoreCopyDb);}finally{await restoreCopyDb.end();}
    unfinishedCopy=request.copy;
    const timeout=budget.remainingMs();
    assert.ok(timeout>0,'No time remains for the atomic restore.');
    await tool('pg_restore',['--single-transaction','--exit-on-error','--no-owner','--no-acl','--dbname='+request.copy,restored],{env:pgEnvironment(restore),timeout});
    unfinishedCopy=undefined;
    budget.check();
    // The atomic restore has closed the reader. Release verified plaintext
    // before the preservation scans while the independently verified object stays retained.
    await unlink(restored);
   });
   gate='copy-migrations-and-preservation';
   const checkerTimeout=budget.phase(releaseBudget.checkerMaxMs,{reserveMs:releaseBudget.reconciliationMs});
   await timePhase(gate,async()=>{
    const result=await tool(process.execPath,['deployment/check-upgrade.mjs'],{env:{...process.env,KINGDOM_RESTORE_TEST_DATABASE:request.copy},progress:true,timeout:checkerTimeout});
    report.restoredCopy=JSON.parse(result);
   });
   budget.phase(releaseBudget.reconciliationMs);
   await timePhase('reconciliation',async()=>{
    if(sourceState){
     gate='rehearsal-reconciliation';
     const copyUrl=new URL(restore.url);copyUrl.pathname='/'+request.copy;
     const copyDb=createDatabase(copyUrl.href);
     try{await reconcileRehearsalCopy(copyDb,process.env);}finally{await copyDb.end();}
     assert.equal(await readSourceState(),sourceState,'Live recovery epoch changed during rehearsal.');
     report.rehearsal={sourceState,copyIdentity:await readRehearsalCopy(lock,request.copy)};
    }else{
     if(process.env.KINGDOM_ERASURE_RECONCILIATION_REQUIRED==='1'||sourceStatus.erasureRecorded){
      gate='copy-erasure-reconciliation';const copyUrl=new URL(restore.url);copyUrl.pathname='/'+request.copy;const copyDb=createDatabase(copyUrl.href);
      try{assert.ok(process.env.KINGDOM_ERASURE_JOURNAL_URL,'Independent erasure journal reader required.');await assertErasureFence(copyDb,{required:true,publicKey:process.env.KINGDOM_ERASURE_VERIFY_KEY,journalUrl:process.env.KINGDOM_ERASURE_JOURNAL_URL,journalToken:process.env.KINGDOM_ERASURE_JOURNAL_READ_TOKEN,journalScope:process.env.KINGDOM_ERASURE_SCOPE_DIGEST});}
      finally{await copyDb.end();}
     }
     gate='copy-world-population-reconciliation';const worldCopyUrl=new URL(restore.url);worldCopyUrl.pathname='/'+request.copy;const worldCopyDb=createDatabase(worldCopyUrl.href);
     try{await assertGraveyardFence(worldCopyDb,{publicKey:process.env.KINGDOM_GRAVEYARD_VERIFY_KEY});}finally{await worldCopyDb.end();}
    }
    // Capture the optional copy identity while the verification lock is held,
    // so independently retained evidence supports replay.
    if(process.env.KINGDOM_COPY_REGISTRATION_ENABLED&&process.env.KINGDOM_COPY_REGISTRATION_ENABLED!=='0'){
     try{report.verifiedCopyIdentity=await captureCopyIdentity(lock,request,report,process.env);registrationReady=true;}
     catch{console.error('COPY_REGISTRATION: FAIL');}
    }
   });
  }
 }finally{
  // Only job-owned temporary files are removed. Keep the verification lock
  // until worker cleanup and any failed-restore session check have finished.
  budget.cleanup();
  try{await timePhase('recovery-cleanup',()=>cleanupRecovery(scratch,lock,folder,unfinishedCopy));}
  catch(error){gate='recovery-cleanup';throw error;}
 }
 gate='verified-recovery-report';budget.report();
 await timePhase(gate,async()=>{checkJobReport(report,request);await putReport(request.urls.reportPut,report,{signal});});
 if(registrationReady){
  try{
   await registerVerifiedCopy({request,report,backupKey:'kingdom-releases/'+request.sha+'/'+request.jobId+'/realm.dump.age'},process.env);
   console.log('COPY_REGISTRATION: PASS');
  }catch{console.error('COPY_REGISTRATION: FAIL');}
 }
}
main().then(()=>console.log('Private release verification completed. No source database was changed.')).catch(()=>{
 console.error('Private release verification failed at '+gate+'. No promotion is authorized; credentials and provider output are withheld.');process.exitCode=1;
});
