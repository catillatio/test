import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,createHash} from 'node:crypto';
import {EventEmitter,once} from 'node:events';
import {readFileSync} from 'node:fs';
import {mkdtemp,mkdir,stat,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {Writable} from 'node:stream';
import {candidateDigest} from '../deployment/release/candidate.mjs';
import {releaseInputs,checkEnvironmentProtection} from '../deployment/release/guard.mjs';
import {checkRequest,checkWorkerEnvironment,checkJobReport,privateDatabase,copyName,protocol,grantLifetimeSeconds,logicalCiphertextLimitBytes,logicalObjectPrefix,requestLifetimeMs} from '../deployment/release/protocol.mjs';
import {signProof,verifyProof,requireReleaseProof} from '../deployment/release/proof.mjs';
import {checkLogicalRetention,recoveryStore} from '../deployment/release/store.mjs';
import {putFile,putLogicalFile,confirmLogicalDuplicate,putReport,getFile,getReport} from '../deployment/release/transfer.mjs';

const ids=Array.from({length:6},(_,i)=>String(i+1).repeat(8)+'-'+String(i+1).repeat(4)+'-4'+String(i+1).repeat(3)+'-8'+String(i+1).repeat(3)+'-'+String(i+1).repeat(12));
const valid={GITHUB_REF:'refs/heads/release/production',GITHUB_EVENT_NAME:'workflow_dispatch',KINGDOM_RELEASE_ENABLED:'true',KINGDOM_RELEASE_TRANSPORT:'private-job-v2',KINGDOM_RAILWAY_AUTODEPLOY_DISABLED:'true',
 GITHUB_SHA:'a'.repeat(40),GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'1',RAILWAY_PROJECT_ID:ids[0],RAILWAY_ENVIRONMENT_ID:ids[1],RAILWAY_GAME_SERVICE_ID:ids[2],RAILWAY_PG_SERVICE_ID:ids[3],RAILWAY_RELEASE_WORKER_SERVICE_ID:ids[4],RAILWAY_VERIFY_PG_SERVICE_ID:ids[5],
 KINGDOM_PRODUCTION_ORIGIN:'https://realm.example',KINGDOM_DATABASE_HOST:'game-db.railway.internal',KINGDOM_DATABASE_NAME:'railway',KINGDOM_RESTORE_DATABASE_HOST:'verify-db.railway.internal'};
function grant(method,issuedAt,lifetimeSeconds=grantLifetimeSeconds('prepare')){
 const url=new URL('https://recovery.storage.example/object');
 const signingDate=new Date(issuedAt).toISOString().replace(/[-:]|[.]\d{3}/g,'');
 for(const [key,value]of Object.entries({
  'X-Amz-Algorithm':'AWS4-HMAC-SHA256','X-Amz-Date':signingDate,'X-Amz-Expires':String(lifetimeSeconds),
  'X-Amz-Signature':'b'.repeat(64),'X-Amz-SignedHeaders':method==='PUT'?'host;if-none-match':'host',
 }))url.searchParams.set(key,value);
 return url.href;
}
const jobId='gh_123_1_'+'c'.repeat(32);
function request(issuedAt=Date.now()){
 const mode='prepare';
 return {protocol,mode,jobId,sha:valid.GITHUB_SHA,candidateDigest:'d'.repeat(64),
  createdAt:new Date(issuedAt).toISOString(),expiresAt:new Date(issuedAt+requestLifetimeMs(mode)).toISOString(),
  projectId:ids[0],environmentId:ids[1],gameServiceId:ids[2],workerServiceId:ids[4],sourceHost:valid.KINGDOM_DATABASE_HOST,sourceDatabase:'railway',restoreHost:valid.KINGDOM_RESTORE_DATABASE_HOST,
  origin:valid.KINGDOM_PRODUCTION_ORIGIN,backupOrigin:'https://recovery.storage.example',backupRecipient:'age1'+'a'.repeat(58),copy:copyName(jobId),
  urls:{backupPut:grant('PUT',issuedAt),backupGet:grant('GET',issuedAt),reportPut:grant('PUT',issuedAt)}};
}
const env={NODE_ENV:'production',KINGDOM_PRIVATE_ALPHA:'1',KINGDOM_RELEASE_WORKER:'1',RAILWAY_PROJECT_ID:ids[0],RAILWAY_ENVIRONMENT_ID:ids[1],RAILWAY_SERVICE_ID:ids[4],RAILWAY_DEPLOYMENT_ID:ids[5],APP_ORIGIN:'https://realm.example',KINGDOM_BACKUP_ORIGIN:'https://recovery.storage.example',DATABASE_URL:'postgres://fixture:fixture@game-db.railway.internal/railway',KINGDOM_RESTORE_DATABASE_URL:'postgres://fixture:fixture@verify-db.railway.internal/railway'};
function report(){const r=request();return {...r,passed:true,workerDeploymentId:ids[5],sourceClusterDigest:'1'.repeat(64),restoreClusterDigest:'2'.repeat(64),accounts:452,bots:450,
 backup:{sha256:'3'.repeat(64),bytes:200000,encryptedSha256:'4'.repeat(64),encryptedBytes:200500,recipient:r.backupRecipient,conditionalWriteVerified:true,exportRoundTripVerified:true},
 restoredCopy:{passed:true,accounts:452,bots:450,existingTablesVerified:64,migrationReplay:'unchanged',liveDatabaseConnected:false,restoredDatabase:r.copy,restoredHost:r.restoreHost,sha256:'5'.repeat(64)}};}
const keys=generateKeyPairSync('ed25519'),privatePem=keys.privateKey.export({type:'pkcs8',format:'pem'}),publicPem=keys.publicKey.export({type:'spki',format:'pem'});
const gameEnv={...env,RAILWAY_SERVICE_ID:ids[2],KINGDOM_RELEASE_SHA:valid.GITHUB_SHA,KINGDOM_RESTORE_TEST_DATABASE:copyName(jobId)};delete gameEnv.KINGDOM_RELEASE_WORKER;
function proof(){return {protocol:'kingdom-release-proof-v2',repository:'catillatio/test',branch:'release/production',approvalEnvironment:'production',jobId,sha:valid.GITHUB_SHA,candidateDigest:'d'.repeat(64),projectId:ids[0],environmentId:ids[1],gameServiceId:ids[2],sourceHost:valid.KINGDOM_DATABASE_HOST,sourceDatabase:'railway',restoreHost:valid.KINGDOM_RESTORE_DATABASE_HOST,origin:'https://realm.example',copy:copyName(jobId),backupSha256:'3'.repeat(64),backupBytes:200000,encryptedSha256:'4'.repeat(64),preservationSha256:'5'.repeat(64),artifactId:'123456',independentRecoveryVerified:true,backupKeyVerified:true,issuedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+3600000).toISOString()};}

test('release setup fails closed for old transport, wrong branch, unapproved triggers, disabled setup and conflicting service/database identities',()=>{
 assert.equal(releaseInputs(valid).sha,valid.GITHUB_SHA);
 for(const changed of [{GITHUB_REF:'refs/heads/main'},{GITHUB_EVENT_NAME:'push'},{KINGDOM_RELEASE_ENABLED:'false'},{KINGDOM_RELEASE_TRANSPORT:undefined},{RAILWAY_RELEASE_WORKER_SERVICE_ID:ids[2]},{RAILWAY_VERIFY_PG_SERVICE_ID:ids[3]},{KINGDOM_RESTORE_DATABASE_HOST:valid.KINGDOM_DATABASE_HOST},{KINGDOM_PRODUCTION_ORIGIN:'http://realm.example'},{GITHUB_SHA:'latest'},{NODE_TLS_REJECT_UNAUTHORIZED:'0'}])assert.throws(()=>releaseInputs({...valid,...changed}));
});
test('the single exact owner approval and production-only environment restriction remain required',()=>{
 const e={can_admins_bypass:false,deployment_branch_policy:{custom_branch_policies:true},protection_rules:[{type:'required_reviewers',reviewers:[{type:'User',reviewer:{login:'catillatio'}}]}]};
 checkEnvironmentProtection(e,'catillatio');for(const changed of [{can_admins_bypass:true},{protection_rules:[]},{deployment_branch_policy:{custom_branch_policies:false}}])assert.throws(()=>checkEnvironmentProtection({...e,...changed},'catillatio'));
 assert.throws(()=>checkEnvironmentProtection(e,'stranger'));
});
test('private database selection rejects public targets, source copies, connection overrides and aliasing the source',()=>{
 assert.equal(privateDatabase(env.DATABASE_URL).name,'railway');
 for(const url of ['postgres://fixture@localhost/railway','postgres://fixture@tcp.proxy.example/railway',env.DATABASE_URL+'?host=evil.example',env.DATABASE_URL+'_restore_test',env.DATABASE_URL.replace('/railway',':6543/railway')])assert.throws(()=>privateDatabase(url));
 assert.throws(()=>privateDatabase('credential-fixture-not-a-url'),error=>{assert.doesNotMatch(error.message,/credential-fixture/);return true;});
 assert.throws(()=>checkWorkerEnvironment({...env,KINGDOM_RESTORE_DATABASE_URL:env.DATABASE_URL},request()));
});
test('worker request requires current nonce, scoped conditional HTTPS grants and an independent restore service',()=>{
 const issuedAt=Date.now(),job=request(issuedAt);
 checkRequest(job,{now:issuedAt});checkWorkerEnvironment(env,job);
 for(const changed of [
  {mode:'initialize'},{copy:'railway'},{sha:'latest'},{expiresAt:new Date(issuedAt-1).toISOString()},
  {createdAt:new Date(issuedAt+120000).toISOString()},{restoreHost:valid.KINGDOM_DATABASE_HOST},
  {urls:{...job.urls,backupPut:job.urls.backupGet}},{urls:{...job.urls,backupGet:job.urls.backupGet.replace('https:','http:')}},
 ])assert.throws(()=>checkRequest({...job,...changed},{now:issuedAt}));
 for(const changed of [{RAILWAY_SERVICE_ID:ids[2]},{KINGDOM_RELEASE_WORKER:undefined},{KINGDOM_DEV_PASSWORD:'fixture'},{NODE_TLS_REJECT_UNAUTHORIZED:'0'},{KINGDOM_BACKUP_ORIGIN:'https://other.example'}])assert.throws(()=>checkWorkerEnvironment({...env,...changed},job));
});
test('worker requests reject missing, malformed, and prematurely expiring grants',()=>{
 const issuedAt=Date.parse('2050-01-01T00:00:00Z'),job=request(issuedAt);
 const checkBackupGet=backupGet=>checkRequest({...job,urls:{...job.urls,backupGet}},{now:issuedAt});
 assert.equal(checkBackupGet(job.urls.backupGet).expiresAt,job.expiresAt);

 const unsignedDate=new URL(job.urls.backupGet);
 unsignedDate.searchParams.delete('X-Amz-Date');
 assert.throws(()=>checkBackupGet(unsignedDate.href),/Invalid recovery grant lifetime/);
 unsignedDate.searchParams.set('X-Amz-Date','invalid');
 assert.throws(()=>checkBackupGet(unsignedDate.href),/Invalid recovery grant lifetime/);

 const shortLifetime=Math.floor((Date.parse(job.expiresAt)-issuedAt-1)/1000);
 assert.throws(()=>checkBackupGet(grant('GET',issuedAt,shortLifetime)),/must cover the request lifetime/);
});
test('official S3 signing binds conditional uploads, exact object keys and one-hour grants without network access',async()=>{
 const store=recoveryStore({KINGDOM_BACKUP_ENDPOINT:'https://storage.example',KINGDOM_BACKUP_BUCKET:'realm-backups',KINGDOM_BACKUP_REGION:'auto',KINGDOM_BACKUP_ACCESS_KEY_ID:'fixture-only',KINGDOM_BACKUP_SECRET_ACCESS_KEY:'fixture-only'});
 try{
  const key='kingdom-releases/'+valid.GITHUB_SHA+'/'+jobId+'/realm.dump.age';
  const put=new URL(await store.grant(key,'PUT','prepare'));assert.equal(put.protocol,'https:');assert.equal(put.hostname,'realm-backups.storage.example');assert.equal(put.searchParams.get('X-Amz-SignedHeaders'),'host;if-none-match');assert.equal(put.searchParams.get('X-Amz-Expires'),String(grantLifetimeSeconds('prepare')));
  const exported=new URL(await store.grant(key,'GET','export'));
  assert.equal(exported.pathname,put.pathname);
  assert.equal(exported.searchParams.get('X-Amz-Expires'),String(grantLifetimeSeconds('export')));
  await assert.rejects(store.grant(key,'PUT','export'));
  await assert.rejects(store.grant(key,'GET','verify'));
  await assert.rejects(store.grant('../other.dump','PUT','prepare'));
 }finally{store.close();}
});
test('logical grants cover only the fresh archive and its report without permitting overwrite',async()=>{
 const store=recoveryStore({KINGDOM_BACKUP_ENDPOINT:'https://storage.example',KINGDOM_BACKUP_BUCKET:'realm-backups',KINGDOM_BACKUP_REGION:'auto',KINGDOM_BACKUP_ACCESS_KEY_ID:'fixture-only',KINGDOM_BACKUP_SECRET_ACCESS_KEY:'fixture-only'});
 try{
  const prefix=logicalObjectPrefix(valid.GITHUB_SHA,jobId);
  for(const file of ['logical.json','realm.dump.age']){
   const put=new URL(await store.grant(prefix+file,'PUT','logical'));
   const get=new URL(await store.grant(prefix+file,'GET','logical'));
   assert.equal(put.pathname,get.pathname);
   assert.equal(put.searchParams.get('X-Amz-SignedHeaders'),'host;if-none-match');
   assert.equal(put.searchParams.get('X-Amz-Expires'),String(grantLifetimeSeconds('logical')));
  }
  assert.equal(new URL(await store.grant(prefix+'realm.dump.age','GET','export')).pathname,'/'+prefix+'realm.dump.age');
  await assert.rejects(store.grant(prefix.replace('kingdom-logical/','kingdom-releases/')+'realm.dump.age','PUT','logical'));
  assert.throws(()=>logicalObjectPrefix(valid.GITHUB_SHA,jobId.replace('_1_','_2_')));
  await assert.rejects(store.grant(prefix+'prepare.json','PUT','logical'));
  await assert.rejects(store.grant(prefix+'logical.json','PUT','prepare'));
  await assert.rejects(store.grant(prefix+'logical.json','GET','export'));
  const synthetic=await store.logicalProbeGrants(valid.GITHUB_SHA,valid.GITHUB_RUN_ID);
  const put=new URL(synthetic.put),get=new URL(synthetic.get);
  assert.match(put.pathname,new RegExp('^/kingdom-logical/conditional-probe/'+valid.GITHUB_SHA+'/'+valid.GITHUB_RUN_ID+'_[a-f0-9]{32}\\.bin$'));
  assert.equal(get.pathname,put.pathname);
  assert.equal(put.searchParams.get('X-Amz-SignedHeaders'),'host;if-none-match');
  assert.equal(get.searchParams.get('X-Amz-SignedHeaders'),'host');
  assert.equal(put.searchParams.get('X-Amz-Expires'),'90');
  await assert.rejects(store.logicalProbeGrants(valid.GITHUB_SHA,'../other'));
 }finally{store.close();}
});
test('logical retention requires a read-only exact prefix rule of at most seven days',async()=>{
 const rule={ID:'logical-expiry',Status:'Enabled',Filter:{Prefix:'kingdom-logical/'},Expiration:{Days:7}};
 const check=rules=>checkLogicalRetention({send:async command=>{
  assert.equal(command.constructor.name,'GetBucketLifecycleConfigurationCommand');
  assert.deepEqual(command.input,{Bucket:'realm-backups'});
  return {Rules:rules};
 }},'realm-backups');
 assert.equal(await check([rule,{...rule,Filter:{Prefix:'independent-archive/'}}]),7);
 for(const rules of [[],[{...rule,Status:'Disabled'}],[{...rule,Expiration:{Days:8}}],
  [rule,{...rule,Filter:{Prefix:''}}],[rule,{...rule,Filter:{Prefix:'kingdom-logical/old/'}}],
  [rule,{...rule,Filter:{Tag:{Key:'scope',Value:'other'}}}],[{...rule,Filter:{Prefix:'kingdom-releases/'}}]]){
  await assert.rejects(check(rules));
 }
});
test('logical recovery sends one exact bounded PUT body',async t=>{
 const root=await mkdtemp(join(tmpdir(),'kingdom-logical-upload-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const path=join(root,'ciphertext'),payload=Buffer.alloc(256*1024,37);
 await writeFile(path,payload);
 const calls=[],chunks=[];
 const request=(url,options,respond)=>{
  calls.push(url);
  assert.equal(options.method,'PUT');assert.equal(options.agent,false);
  assert.equal(options.headers['if-none-match'],'*');
  assert.equal(Number(options.headers['content-length']),payload.byteLength);
  const outgoing=new Writable({write(chunk,_encoding,next){chunks.push(chunk);next();}});
  outgoing.once('finish',()=>respond({statusCode:200,destroy(){}}));
  return outgoing;
 };
 const url='https://storage.example/kingdom-logical/exact/ciphertext';
 await putLogicalFile(url,path,{request});
 assert.deepEqual(calls,[url]);
 assert.deepEqual(Buffer.concat(chunks),payload);
});
test('logical duplicate needs final 412 and sends one fixed byte to an exact temporary key',async()=>{
 const path=logicalObjectPrefix(valid.GITHUB_SHA,jobId)+'realm.dump.age';
 const url='https://storage.example/'+path+'?X-Amz-SignedHeaders=host%3Bif-none-match';
 async function check({status,abort,networkError}){
  let calls=0,closed=0,bodyBytes=0,observed;
  const controller=new AbortController();
  const request=(target,options,respond)=>{
   calls++;
   assert.equal(target,url);assert.equal(options.method,'PUT');assert.equal(options.agent,false);
   assert.equal(options.headers['if-none-match'],'*');assert.equal(options.headers.expect,undefined);
   assert.equal(options.headers['content-length'],'1');
   const task=new EventEmitter();
   task.write=()=>assert.fail('Conditional duplicate attempted a streamed body.');
   task.destroy=()=>{closed++;};
   options.signal.addEventListener('abort',()=>task.emit('error'),{once:true});
   task.end=body=>{
    assert.equal(body,'B');bodyBytes+=Buffer.byteLength(body);
    queueMicrotask(()=>{
     if(abort)controller.abort();
     else if(networkError)task.emit('error');
     else respond({statusCode:status,destroy(){}});
    });
   };
   return task;
  };
  const result=confirmLogicalDuplicate(url,{request,signal:controller.signal,onStatus:value=>{observed=value;}});
  if(status===412)assert.equal(await result,412);
  else await assert.rejects(result,abort||networkError?/duplicate PUT failed/:/did not enforce/);
  assert.equal(calls,1);assert.equal(closed,1);assert.equal(bodyBytes,1);
  assert.equal(observed,abort||networkError?undefined:status??null);
 }
 for(const status of [412,200,307,403,409,undefined])await check({status});
 await check({abort:true});
 await check({networkError:true});
 for(const wrongTarget of [url.replace('kingdom-logical/','kingdom-releases/'),url.replace('realm.dump.age','logical.json'),url.split('?')[0]]){
  await assert.rejects(confirmLogicalDuplicate(wrongTarget,{request:()=>assert.fail('An unscoped request reached the network.')}));
 }
});
test('all transfer helpers reject plaintext transport before opening any file or network request',async()=>{
 await assert.rejects(putFile('http://example.invalid','missing'));await assert.rejects(putReport('http://example.invalid',{}));await assert.rejects(getFile('http://example.invalid','missing',{}));await assert.rejects(getReport('http://example.invalid'));
});
test('initial and early conditional PUT close the original archive descriptor before returning',async t=>{
 const root=await mkdtemp(join(tmpdir(),'kingdom-upload-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const path=join(root,'ciphertext'),payload=Buffer.alloc(256*1024,37);
 await writeFile(path,payload);
 const bodies=[];
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  assert.equal(options.method,'PUT');assert.equal(options.redirect,'error');
  assert.equal(options.headers['if-none-match'],'*');
  assert.equal(Number(options.headers['content-length']),payload.byteLength);
  const body=options.body;bodies.push(body);
  if(bodies.length===1){
   const chunks=[];
   for await(const chunk of body)chunks.push(chunk);
   assert.deepEqual(Buffer.concat(chunks),payload);
   return new Response(null,{status:200});
  }
  await once(body,'open');
  assert.equal(body.closed,false);
  assert.equal(body.bytesRead,0);
  return new Response(null,{status:412});
 });
 await putFile('https://storage.example/ciphertext',path);
 assert.equal(bodies[0].closed,true);
 await putFile('https://storage.example/ciphertext',path,{verifyExisting:true});
 assert.equal(bodies[1].closed,true);
 assert.equal(bodies[1].fd,null);
});

test('conditional PUT failures and cancellation still close the descriptor',async t=>{
 const root=await mkdtemp(join(tmpdir(),'kingdom-upload-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const path=join(root,'ciphertext');await writeFile(path,'synthetic ciphertext');
 let body;
 const fetch=t.mock.method(globalThis,'fetch',async(url,options)=>{
  body=options.body;await once(body,'open');
  return new Response(null,{status:200});
 });
 await assert.rejects(putFile('https://storage.example/ciphertext',path,{verifyExisting:true}),/did not enforce conditional writes/);
 assert.equal(body.closed,true);
 const abort=new AbortController();
 fetch.mock.mockImplementation(async(url,options)=>{
  body=options.body;await once(body,'open');abort.abort();
  throw abort.signal.reason;
 });
 await assert.rejects(putFile('https://storage.example/ciphertext',path,{verifyExisting:true,signal:abort.signal}),{name:'AbortError'});
 assert.equal(body.closed,true);
 assert.equal(body.fd,null);
});

test('a readback exceeding the verified ciphertext size is never written past that limit',async t=>{
 const root=await mkdtemp(join(tmpdir(),'kingdom-download-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const path=join(root,'readback'),payload=Buffer.alloc(1024,37);
 t.mock.method(globalThis,'fetch',async()=>new Response(new ReadableStream({start(controller){
  controller.enqueue(payload);
  controller.enqueue(new Uint8Array([1]));
  controller.close();
 }}),{status:200}));
 await assert.rejects(getFile('https://storage.example/ciphertext',path,{bytes:payload.length,sha256:createHash('sha256').update(payload).digest('hex')}),/exceeds its verified length/);
 const file=await stat(path).catch(error=>{if(error.code!=='ENOENT')throw error;});
 assert.ok(!file||file.size<=payload.length);
});

test('independent readback rejects changed bytes even at the original ciphertext length',async t=>{
 const root=await mkdtemp(join(tmpdir(),'kingdom-checksum-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 t.mock.method(globalThis,'fetch',async()=>new Response('B',{status:200,headers:{'content-length':'1'}}));
 const original={bytes:1,sha256:createHash('sha256').update('A').digest('hex')};
 await assert.rejects(getFile('https://storage.example/ciphertext',join(root,'readback'),original),/Independent recovery checksum mismatch/);
});

test('a successful job report requires the real exported-object round trip, exact deployment and full data preservation',async()=>{
 checkJobReport(report(),request());
 for(const changed of [{passed:false},{sha:'f'.repeat(40)},{bots:449},{accounts:0},{workerDeploymentId:'fake'},{restoreClusterDigest:'1'.repeat(64)},
  {backup:{...report().backup,conditionalWriteVerified:false}},{backup:{...report().backup,exportRoundTripVerified:false}},{backup:{...report().backup,encryptedBytes:888}},
  {restoredCopy:{...report().restoredCopy,passed:false}},{restoredCopy:{...report().restoredCopy,bots:449}},
  {restoredCopy:{...report().restoredCopy,migrationReplay:'changed'}},{restoredCopy:{...report().restoredCopy,liveDatabaseConnected:true}},
  {restoredCopy:{...report().restoredCopy,restoredHost:valid.KINGDOM_DATABASE_HOST}},{restoredCopy:{...report().restoredCopy,existingTablesVerified:2}}])assert.throws(()=>checkJobReport({...report(),...changed},request()));
 const folder=await mkdtemp(join(tmpdir(),'retained-recovery-'));
 try{
  const root=join(folder,'verified-backup');await mkdir(root);
  const bytes=Buffer.alloc(200500,47),r=request(),saved=report();r.candidateDigest=await candidateDigest();saved.candidateDigest=r.candidateDigest;
  saved.backup.encryptedSha256=createHash('sha256').update(bytes).digest('hex');
  await writeFile(join(root,'backup-manifest.json'),JSON.stringify({request:r,report:saved}));await writeFile(join(root,'realm.dump.age'),bytes);
  const options={env:{PATH:process.env.PATH,RUNNER_TEMP:folder,GITHUB_SHA:valid.GITHUB_SHA},stdio:'pipe'};
  assert.match(String(execFileSync(process.execPath,['deployment/release/check-recovery.mjs'],options)),/matches the checked candidate/);
  bytes[0]^=255;await writeFile(join(root,'realm.dump.age'),bytes);
  assert.throws(()=>execFileSync(process.execPath,['deployment/release/check-recovery.mjs'],options));
 }finally{await rm(folder,{recursive:true,force:true});}
});
test('post-deployment verification is aggregate read-only status, not a provisioning operation',()=>{
 const expected={...request(),mode:'verify'},r={...report(),mode:'verify',schemaHead:'055_achievement_gold_lookup.sql',active_bots:450,initialized:true};
 assert.equal(checkJobReport(r,expected),r);
 for(const changed of [{active_bots:0},{initialized:false}])assert.throws(()=>checkJobReport({...r,...changed},expected));
});
test('post-deployment verification rejects stale, unexpected and missing schema heads',async t=>{
 const expected={...request(),mode:'verify'},r={...report(),mode:'verify',schemaHead:'055_achievement_gold_lookup.sql',active_bots:450,initialized:true};
 for(const [label,schemaHead]of [['stale 054','054_account_erasure.sql'],['future 056','056_unreviewed.sql'],['stale 027','053_play_account_safety.sql'],['stale 026','026_living_competition.sql'],['historical 019','019_champions_and_rivalries.sql'],['stale 020','020_game_feel.sql'],['stale 021','021_player_attention.sql'],['stale 022','022_player_foundations.sql'],['stale 023','023_expansion_compatibility.sql'],['stale 024','024_level100_expansion.sql'],['stale 025','025_level100_population.sql'],['unrecognized 026','026_unexpected.sql'],['unexpected 027','027_unexpected.sql'],['missing',undefined],['null',null]]){
  await t.test(label,()=>assert.throws(()=>checkJobReport({...r,schemaHead},expected),{code:'ERR_ASSERTION',actual:schemaHead,expected:'055_achievement_gold_lookup.sql'}));
 }
});
test('a current 028 report still rejects mismatched commits and invalid total or active bot counts',async t=>{
 const expected={...request(),mode:'verify'},r={...report(),mode:'verify',schemaHead:'055_achievement_gold_lookup.sql',active_bots:450,initialized:true};
 for(const [label,changed]of [['wrong commit',{sha:'f'.repeat(40)}],['missing bot',{bots:449}],['extra bot',{bots:451}],['missing bot count',{bots:undefined}],['inactive bot',{active_bots:449}],['extra active bot',{active_bots:451}],['missing active count',{active_bots:undefined}]]){
  await t.test(label,()=>assert.throws(()=>checkJobReport({...r,...changed},expected),{code:'ERR_ASSERTION'}));
 }
});
test('signed migration approval binds exact code, source, separate restored copy, recovery artifact and target service',()=>{
 const p=proof();assert.equal(verifyProof(signProof(p,privatePem),publicPem,gameEnv,p.candidateDigest).sha,p.sha);
 for(const changed of [{sha:'e'.repeat(40)},{candidateDigest:'e'.repeat(64)},{branch:'main'},{repository:'other/repo'},{gameServiceId:ids[4]},{projectId:ids[5]},{origin:'https://other.example'},{sourceHost:valid.KINGDOM_RESTORE_DATABASE_HOST},{sourceDatabase:'other'},{restoreHost:valid.KINGDOM_DATABASE_HOST},{copy:'railway'},{artifactId:''},{independentRecoveryVerified:false},{backupKeyVerified:false},{backupBytes:888},{backupSha256:'invalid'},{expiresAt:new Date(Date.now()-1).toISOString()}])assert.throws(()=>verifyProof(signProof({...p,...changed},privatePem),publicPem,gameEnv,p.candidateDigest));
 assert.throws(()=>verifyProof(signProof(p,privatePem),publicPem,{...gameEnv,KINGDOM_RELEASE_SHA:'f'.repeat(40)},p.candidateDigest));
});
test('tampering, wrong signing keys and placing the private key in Railway are rejected',()=>{
 const encoded=signProof(proof(),privatePem),envelope=JSON.parse(Buffer.from(encoded,'base64url'));
 envelope.payload=Buffer.from(JSON.stringify({...proof(),backupBytes:999999})).toString('base64url');
 assert.throws(()=>verifyProof(Buffer.from(JSON.stringify(envelope)).toString('base64url'),publicPem,gameEnv,'d'.repeat(64)));
 const wrong=generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'pem'});
 assert.throws(()=>verifyProof(encoded,wrong,gameEnv,'d'.repeat(64)));assert.throws(()=>verifyProof(encoded,privatePem,gameEnv,'d'.repeat(64)));
});
test('legacy manual mode is compatible, but invalid automated mode and worker role cannot bypass the signed gate',async()=>{
 assert.equal(await requireReleaseProof({}),null);await assert.rejects(requireReleaseProof({KINGDOM_AUTOMATED_RELEASES:'2'}));
 for(const file of ['deployment/start.mjs','deployment/migrate.mjs']){
  let message='';try{execFileSync(process.execPath,[file],{env:{PATH:process.env.PATH,KINGDOM_RELEASE_WORKER:'1'},stdio:'pipe'});}catch(error){message=String(error.stderr);}
  assert.match(message,/private verification job cannot/);
 }
});
test('production migration refuses absent approval before attempting a source connection',()=>{
 let message='';try{execFileSync(process.execPath,['deployment/migrate.mjs'],{env:{PATH:process.env.PATH,...gameEnv,KINGDOM_AUTOMATED_RELEASES:'1'},stdio:'pipe'});}catch(error){message=String(error.stderr);}
 assert.match(message,/No production migration was authorized/);assert.doesNotMatch(message,/getaddrinfo|ENOTFOUND|password authentication/);
});
test('workflow remains manual, serialized, environment-approved and independently retains recovery before signing promotion',()=>{
 const workflow=readFileSync(new URL('../../.github/workflows/production-release.yml',import.meta.url),'utf8');
 assert.match(workflow,/workflow_dispatch/);assert.doesNotMatch(workflow,/pull_request_target:|^  push:/m);assert.match(workflow,/environment: production/);assert.match(workflow,/cancel-in-progress: false/);assert.match(workflow,/if: inputs.promote/);assert.match(workflow,/f518230646acc7a6a7a67365e7642618f659d5d8cdd7cf8c180336140d0504eb/);
 const prepare=workflow.indexOf('run.mjs prepare'),upload=workflow.indexOf('actions/upload-artifact',prepare),download=workflow.indexOf('actions/download-artifact',upload),verify=workflow.indexOf('check-recovery.mjs',download),promote=workflow.indexOf('run.mjs promote');assert.ok(prepare<upload&&upload<download&&download<verify&&verify<promote);
 const runner=readFileSync(new URL('../deployment/release/run.mjs',import.meta.url),'utf8');
 assert.match(runner,/--skip-deploys/);assert.match(runner,/signProof/);assert.match(runner,/verified-backup/);assert.match(runner,/workerDeploymentId/);assert.doesNotMatch(workflow+runner,/RAILWAY_SSH_|StrictHostKeyChecking|ssh-keyscan|trust.on.first.use|['"]ssh['"]|db:seed|db:reset|dev:bots|grant-gray|initializePrivateAlpha/);
 const worker=readFileSync(new URL('../deployment/release/worker.mjs',import.meta.url),'utf8');assert.match(worker,/READ ONLY/);assert.match(worker,/default_transaction_read_only=on/);assert.doesNotMatch(worker,/dropdb|--clean|TRUNCATE|initializePrivateAlpha/);
 const migration=readFileSync(new URL('../deployment/migrate.mjs',import.meta.url),'utf8');
 const proofCheck=migration.search(/await requireReleaseProof\(\)/);
 const preservationCheck=migration.search(/upgradeReport\.sha256,\s*approval\.preservationSha256/);
 const copyCheck=migration.search(/await reconcileRehearsalCopy\(copy,\s*process\.env\)/);
 const livePool=migration.search(/^\s*db\s*=\s*createDatabase\(config\.databaseUrl\)/m);
 const epochCheck=migration.search(/await readRehearsalState\(db\),\s*rehearsal\.sourceState/);
 const liveMigration=migration.search(/await migrate\(db\)/);
 assert.ok(proofCheck>=0&&proofCheck<preservationCheck&&preservationCheck<copyCheck&&copyCheck<livePool,'Release proof, preservation and copy verification precede opening the live pool.');
 assert.ok(livePool<epochCheck&&epochCheck<liveMigration,'The live recovery epoch is checked before live migrations.');
 const image=readFileSync(new URL('../deployment/release/Dockerfile',import.meta.url),'utf8');assert.match(image,/ENTRYPOINT \[\]/);assert.match(image,/USER postgres/);
});

test('Current gameplay schema pin advancement leaves prepare backup and restoration gates mandatory',()=>{
 const r=report();for(const changed of [{restoredCopy:{...r.restoredCopy,passed:false}},{backup:{...r.backup,exportRoundTripVerified:false}}])assert.throws(()=>checkJobReport({...r,...changed},request()),{code:'ERR_ASSERTION'});
});
