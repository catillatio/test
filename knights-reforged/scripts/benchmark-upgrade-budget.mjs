// Explicit local/disposable benchmark. Never invoked by startup or release.
import assert from 'node:assert/strict';
import pg from 'pg';
import {randomUUID,createHash,generateKeyPairSync} from 'node:crypto';
import {spawn} from 'node:child_process';
import {readFile,writeFile,stat,unlink,mkdir,mkdtemp,rmdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join,resolve,isAbsolute} from 'node:path';
import {performance} from 'node:perf_hooks';
import {createReadStream,createWriteStream} from 'node:fs';
import {createInterface} from 'node:readline';
import {finished} from 'node:stream/promises';
import {fixtureUrl} from './ci/isolation.mjs';

const root=fileURLToPath(new URL('../',import.meta.url)),base=fixtureUrl(process.env.TEST_DATABASE_URL);
const mode=process.argv[2],label=process.argv[3]??'candidate';
assert.ok(['--prepare','--measure','--fail-restore'].includes(mode));assert.ok(['baseline','candidate'].includes(label));
const profile=process.env.SNAPSHOT_BUDGET_PROFILE??'smoke';
assert.ok(['smoke','current','growth'].includes(profile));
assert.ok(process.env.SNAPSHOT_BUDGET_OUTPUT&&isAbsolute(process.env.SNAPSHOT_BUDGET_OUTPUT),
 'Specify an absolute disposable benchmark output directory on disk.');
const directory=resolve(process.env.SNAPSHOT_BUDGET_OUTPUT);
await mkdir(directory,{recursive:true,mode:0o700});
const archive=join(directory,profile+'.dump');
const growAfterCurrent=process.env.SNAPSHOT_GROW_AFTER_CURRENT==='1';
assert.ok(!growAfterCurrent||(mode==='--measure'&&profile==='current'&&label==='candidate'));
const spillTablespace=process.env.SNAPSHOT_CHECKER_TEMP_TABLESPACE;
if(spillTablespace)assert.match(spillTablespace,/^kr_budget_[a-z0-9_]+$/,'Use a dedicated disposable tablespace.');
const restoreUsesSpill=process.env.SNAPSHOT_USE_SPILL_DURING_RESTORE==='1';
assert.ok(!restoreUsesSpill||spillTablespace,'A disposable tablespace is required for restore spill.');
const timeoutMs=Number(process.env.SNAPSHOT_BUDGET_TIMEOUT_MS??3_600_000);
assert.ok(Number.isSafeInteger(timeoutMs)&&timeoutMs>=1000&&timeoutMs<=7_200_000);
const binaries=process.env.SNAPSHOT_PG_BIN;assert.ok(binaries&&isAbsolute(binaries),'Specify the compatible local PostgreSQL client binary directory');
const nonce=randomUUID().replaceAll('-',''),name='kc_budget_'+nonce+'_restore_test',target=new URL(base);target.pathname='/'+name;
const prefix=join(directory,(mode==='--prepare'?'fixture':label)+'-'+nonce),trace=prefix+'-tables.jsonl';
const admin=new pg.Client({connectionString:base.href});await admin.connect();let created=false,temporaryChecker;
function pgEnvironment(){return {PATH:process.env.PATH,LD_LIBRARY_PATH:process.env.LD_LIBRARY_PATH??'',PGHOST:base.hostname,PGPORT:base.port||'5432',PGUSER:decodeURIComponent(base.username),PGPASSWORD:decodeURIComponent(base.password),PGPASSFILE:'/dev/null',PGCONNECT_TIMEOUT:'5'};}
async function execute(executable,args,env,timeout=timeoutMs,progress){
 return await new Promise((resolve,reject)=>{
  const child=spawn(executable,args,{cwd:root,env,stdio:['ignore','pipe','pipe']});let stdout='',stderr='',timedOut=false,killTimer;
  const timer=setTimeout(()=>{timedOut=true;child.kill('SIGTERM');killTimer=setTimeout(()=>child.kill('SIGKILL'),5000);},timeout);
  child.stdout.on('data',x=>stdout+=x);
  child.stderr.on('data',x=>stderr+=x);
  if(progress){
   const started=performance.now();
   createInterface({input:child.stderr}).on('line',line=>progress.write(JSON.stringify({elapsedMs:performance.now()-started,line})+'\n'));
  }
  child.once('error',error=>{clearTimeout(timer);clearTimeout(killTimer);reject(error);});
  child.once('close',(code,signal)=>{clearTimeout(timer);clearTimeout(killTimer);resolve({code,signal,timedOut,stdout,stderr});});
 });
}
async function archiveDigest(path=archive){
 const hash=createHash('sha256');for await(const chunk of createReadStream(path))hash.update(chunk);return hash.digest('hex');
}
async function prepareArchive(output,fixture,outputPrefix){
 const dumpStart=performance.now();
 const dumped=await execute(join(binaries,'pg_dump'),['--format=custom','--compress=zstd:3','--no-owner','--no-acl','--dbname='+name,'--file='+output],pgEnvironment());
 assert.equal(dumped.code,0,'Local synthetic dump failed: '+dumped.stderr);
 const dumpMs=performance.now()-dumpStart;
 const list=await execute(join(binaries,'pg_restore'),['--list',output],pgEnvironment());
 assert.equal(list.code,0,'Local archive is invalid');
 const report={synthetic:true,productionConnected:false,...fixture,dumpMs,archive:output,archiveBytes:(await stat(output)).size,archiveSha256:await archiveDigest(output)};
 await writeFile(outputPrefix+'-fixture.json',JSON.stringify(report,null,2)+'\n');
 await writeFile(outputPrefix+'-archive-list.txt',list.stdout);
 console.log(JSON.stringify(report));
}
try{
 const serverVersion=Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num);
 assert.ok(serverVersion>=180000&&serverVersion<190000,'Use a disposable PostgreSQL 18 server.');
 for(const tool of ['pg_dump','pg_restore']){
  const version=await execute(join(binaries,tool),['--version'],pgEnvironment(),5000);
  assert.equal(version.code,0);
  assert.match(version.stdout,new RegExp('^'+tool+' '+String.raw`\(PostgreSQL\) 18\.`),'Use matching PostgreSQL 18 tools.');
 }
 await admin.query('CREATE DATABASE "'+name+'" TEMPLATE template0');created=true;
 if(mode==='--prepare'){
  await assert.rejects(stat(archive),{code:'ENOENT'},'Never overwrite another archive');
  const {seedSnapshotBudgetFixture}=await import('../tests/fixtures/snapshot-budget-seed.mjs');
  const fixture=await seedSnapshotBudgetFixture(target.href,profile);
  await prepareArchive(archive,fixture,prefix);
 }else{
  let checker=join(root,'deployment/check-upgrade.mjs');
  if(label==='baseline'){
   const ref=process.env.SNAPSHOT_BASELINE_REF??'cd1fc8e5052c023bb95f9a808ed7ebe1be4c482a';assert.match(ref,/^[a-f0-9]{40}$/);
   const source=await execute('git',['show',ref+':knights-reforged/deployment/check-upgrade.mjs'],{PATH:process.env.PATH},30000);assert.equal(source.code,0,'Baseline source unavailable');
   temporaryChecker=join(root,'deployment/kr-budget-baseline-'+nonce+'.mjs');await writeFile(temporaryChecker,source.stdout,{flag:'wx',mode:0o600});checker=temporaryChecker;
  }
  const sourceHash=async()=>createHash('sha256').update(await readFile(checker)).digest('hex'),sourceSha256=await sourceHash();
  const migrationHash=async()=>createHash('sha256').update(await readFile(join(root,'migrations/055_achievement_gold_lookup.sql'))).digest('hex'),migration055Sha256=await migrationHash();
  const archiveSha256=await archiveDigest();if(process.env.SNAPSHOT_ARCHIVE_SHA256)assert.equal(archiveSha256,process.env.SNAPSHOT_ARCHIVE_SHA256,'Fixture archive changed');
  const settings=(await admin.query("SELECT name,setting,unit FROM pg_settings WHERE name=ANY($1::text[])",[['autovacuum','shared_buffers','work_mem','data_checksums','jit','max_parallel_workers_per_gather','max_wal_size','checkpoint_timeout','fsync','full_page_writes']])).rows;
  const postgresLog=process.env.SNAPSHOT_PG_LOG;const logStart=postgresLog?(await stat(postgresLog)).size:0;
  const {createDatabase}=await import('../dist/db.js');
  const {prepareRecoveryFunctionPrivileges}=await import('../dist/application-privileges.js');
  const copy=createDatabase(target.href);
  try{await prepareRecoveryFunctionPrivileges(copy);}finally{await copy.end();}
  const restoreTimeout=mode==='--fail-restore'?Number(process.env.SNAPSHOT_FAILURE_TIMEOUT_MS??1500):timeoutMs;
  assert.ok(Number.isSafeInteger(restoreTimeout)&&restoreTimeout>0&&restoreTimeout<=timeoutMs,'Invalid restore timeout.');
  if(restoreUsesSpill)await admin.query('ALTER DATABASE "'+name+'" SET temp_tablespaces TO "'+spillTablespace+'"');
  const restoreLog=createWriteStream(prefix+'-restore.jsonl',{flags:'wx',mode:0o600});
  const restoreStarted=performance.now(),restored=await execute(join(binaries,'pg_restore'),['--verbose','--single-transaction','--exit-on-error','--no-owner','--no-acl','--dbname='+name,archive],
   {...pgEnvironment(),PGAPPNAME:'kr-benchmark-restore',PGOPTIONS:'-c log_min_duration_statement=0'},
   restoreTimeout,restoreLog);
  restoreLog.end();await finished(restoreLog);
  const restoreMs=performance.now()-restoreStarted;
  if(mode==='--fail-restore'){
   assert.ok(restored.timedOut&&restored.code!==0,'Expected the bounded real restore to fail.');
   const stopped=Date.now()+30_000;
   while(Number((await admin.query('SELECT count(*) FROM pg_stat_activity WHERE datname=$1',[name])).rows[0].count)>0){
    assert.ok(Date.now()<stopped,'The cancelled restore backend is still present.');
    await new Promise(resolve=>setTimeout(resolve,100));
   }
   const db=new pg.Client({connectionString:target.href});await db.connect();
   try{
    assert.equal((await db.query("SELECT count(*)::int AS total FROM pg_tables WHERE schemaname='public'")).rows[0].total,0);
    assert.equal((await db.query('SELECT count(*)::int AS total FROM pg_prepared_xacts WHERE database=current_database()')).rows[0].total,0);
   }finally{await db.end();}
   const failure={synthetic:true,profile,archiveSha256,restoreTimeout,restoreMs,atomicRollback:true,backendExited:true};
   await writeFile(prefix+'-failure.json',JSON.stringify(failure,null,2)+'\n');console.log(JSON.stringify(failure));
  }else{
  assert.equal(restored.code,0,'Fresh local restore failed; see '+prefix+'-restore.jsonl');
  console.error(JSON.stringify({phase:'restore-committed',profile,restoreMs}));
  if(spillTablespace)await admin.query('ALTER DATABASE "'+name+'" SET temp_tablespaces TO "'+spillTablespace+'"');
  const lsn=(await admin.query('SELECT pg_current_wal_insert_lsn() AS lsn')).rows[0].lsn;
  const countersBefore=(await admin.query('SELECT temp_files,temp_bytes,blks_read,blks_hit,blk_read_time,blk_write_time FROM pg_stat_database WHERE datname=$1',[name])).rows[0];
  await writeFile(trace,'');
  const checkerLog=createWriteStream(prefix+'-progress.jsonl',{flags:'wx',mode:0o600});
  const started=performance.now();
  const result=await execute(process.execPath,['--max-old-space-size=128','--import',join(root,'tests/fixtures/release-upgrade-budget.mjs'),checker],{
   PATH:process.env.PATH,NODE_NO_WARNINGS:'1',NODE_ENV:'production',KINGDOM_PRIVATE_ALPHA:'1',RAILWAY_SERVICE_ID:'11111111-1111-4111-8111-111111111111',RAILWAY_ENVIRONMENT_ID:'22222222-2222-4222-8222-222222222222',
   DATABASE_URL:'postgres://fixture:synthetic@source.railway.internal/railway',KINGDOM_RESTORE_DATABASE_URL:'postgres://fixture:synthetic@restore.railway.internal/railway',KINGDOM_RESTORE_TEST_DATABASE:name,
   SNAPSHOT_TRACE_HASHES:process.env.SNAPSHOT_TRACE_HASHES??'',SNAPSHOT_EXPLAIN:process.env.SNAPSHOT_EXPLAIN??'',
   FIXTURE_POSTGRES_URL:target.href,FIXTURE_TRACE:trace,FIXTURE_CHECKER_URL:new URL('file://'+checker).href
  },timeoutMs,checkerLog);
  checkerLog.end();await finished(checkerLog);
  const checkerMs=performance.now()-started;
  const reconciliationStart=performance.now();
  let reconciliationMs;
  if(result.code===0){
   const {assertErasureFence}=await import('../dist/privacy/erasure.js');
   const {assertGraveyardFence}=await import('../dist/privacy/graveyard.js');
   const journalPath=await mkdtemp(join(directory,'empty-erasure-journal-'));
   const db=createDatabase(target.href);
   try{
    // This fixture independently verifies the empty journal state with an
    // ephemeral synthetic public key. Populated cases run in privacy tests.
    const {publicKey}=generateKeyPairSync('ed25519');
    await assertErasureFence(db,{required:true,journalPath,publicKey:publicKey.export({format:'pem',type:'spki'})});
    await assertGraveyardFence(db,{});
   }finally{await db.end();await rmdir(journalPath);}
   reconciliationMs=performance.now()-reconciliationStart;
  }
  assert.equal(await sourceHash(),sourceSha256,'Checker source changed during measurement');
  assert.equal(await migrationHash(),migration055Sha256,'Migration source changed during measurement');
  const counters=(await admin.query('SELECT temp_files,temp_bytes,blks_read,blks_hit,blk_read_time,blk_write_time FROM pg_stat_database WHERE datname=$1',[name])).rows[0];
  const walBytes=(await admin.query('SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),$1)::text AS bytes',[lsn])).rows[0].bytes;
  await writeFile(prefix+'-stdout.json',result.stdout);await writeFile(prefix+'-stderr.log',result.stderr);
  if(postgresLog)await writeFile(prefix+'-postgres.log',(await readFile(postgresLog)).subarray(logStart));
  const phases=result.stderr.split('\n').filter(l=>l.startsWith('UPGRADE_PROGRESS: ')).map(l=>JSON.parse(l.slice('UPGRADE_PROGRESS: '.length)));
  const report={synthetic:true,productionConnected:false,label,profile,checkerTempTablespace:spillTablespace??null,restoreUsesSpill,sourceSha256,migration055Sha256,archiveSha256,restoreMs,checkerMs,reconciliationMs,localRestoreAndCheckerMs:restoreMs+checkerMs,code:result.code,signal:result.signal,timedOut:result.timedOut,phases,settings,countersBefore,countersAfter:counters,walBytes,trace};
  await writeFile(prefix+'-result.json',JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
  assert.equal(result.code,0,'Checker failed; retain the evidence, do not count this as passing');assert.equal(phases.length,16);assert.equal(JSON.parse(result.stdout).migrationReplay,'unchanged');
  if(growAfterCurrent){
   const growthArchive=join(directory,'growth.dump');
   await assert.rejects(stat(growthArchive),{code:'ENOENT'},'Never overwrite another archive');
   const {seedSnapshotBudgetFixture}=await import('../tests/fixtures/snapshot-budget-seed.mjs');
   const fixture=await seedSnapshotBudgetFixture(target.href,'growth',{continueCurrent:true});
   await prepareArchive(growthArchive,fixture,join(directory,'fixture-growth-'+nonce));
  }
  }
 }
}finally{
 // Only a new randomly named database created by this invocation, on loopback.
 // No FORCE, adoption, production or historical recovery-copy deletion exists.
 try{if(created)await admin.query('DROP DATABASE "'+name+'"');}finally{await admin.end();if(temporaryChecker)await unlink(temporaryChecker);}
}
