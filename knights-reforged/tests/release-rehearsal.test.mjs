import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {approval,ids,proof,runtimeEnv,workflowEnv} from './fixtures/release-image.mjs';
import {archiveDownloadURL,archiveInputs,archiveVerificationDeadline,checkRehearsal,makeReceipt,readRehearsalArchive,readinessWindowMs,recipientInputs,recordsRehearsal,recoveryArchiveInputs,reuseInputs,selectRehearsal,selectRecoveryArchive} from '../deployment/release/rehearsal.mjs';
import {candidateDigest} from '../deployment/release/candidate.mjs';
import {rehearsalDeadline,signProof,verifyProof} from '../deployment/release/proof.mjs';
import {claimRehearsal} from '../deployment/release/store.mjs';
import {protocol} from '../deployment/release/protocol.mjs';
import {applicationProofProtocol,checkApplicationDiff,checkGabeTree,gabeRecoveryProfile} from '../deployment/release/application-policy.mjs';

const now=Date.parse('2026-12-27T22:30:00Z');
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const pem=publicKey.export({type:'spki',format:'pem'});
const hash=value=>createHash('sha256').update(value).digest('hex');

function fixture(){
 const p=proof(),image=approval(),recipient='age1'+'a'.repeat(58),backupOrigin='https://fixture.invalid';
 const settings={...p,workerServiceId:ids[4],id:'gh_456_1'};
 const env={...workflowEnv(),GITHUB_RUN_ID:'456',GITHUB_ACTOR:'catillatio',GITHUB_TRIGGERING_ACTOR:'catillatio',KINGDOM_RELEASE_OWNER:'Catillatio',
  RAILWAY_PG_SERVICE_ID:ids[3],RAILWAY_VERIFY_PG_SERVICE_ID:ids[5],GH_TOKEN:'synthetic',KINGDOM_BACKUP_ENDPOINT:backupOrigin,
  KINGDOM_BACKUP_BUCKET:'fixture-backup',KINGDOM_BACKUP_REGION:'auto',KINGDOM_BACKUP_RECIPIENT:recipient,KINGDOM_RELEASE_VERIFY_KEY:pem};
 const request={protocol,mode:'prepare',reusable:true,...Object.fromEntries(['jobId','sha','candidateDigest','projectId','environmentId','gameServiceId','workerServiceId','sourceHost','sourceDatabase','restoreHost','copy','origin'].map(k=>[k,settings[k]])),
  createdAt:new Date(now-60*60000).toISOString(),backupRecipient:recipient,backupOrigin};
 const ciphertext=Buffer.alloc(120300,43);
 const report={...request,passed:true,workerDeploymentId:ids[5],accounts:451,bots:450,sourceClusterDigest:'1'.repeat(64),restoreClusterDigest:'2'.repeat(64),
  backup:{recipient,sha256:p.backupSha256,bytes:120000,encryptedSha256:hash(ciphertext),encryptedBytes:ciphertext.length,conditionalWriteVerified:true,exportRoundTripVerified:true},
  restoredCopy:{passed:true,accounts:451,bots:450,existingTablesVerified:106,migrationReplay:'unchanged',liveDatabaseConnected:false,restoredDatabase:p.copy,restoredHost:p.restoreHost,sha256:p.preservationSha256},
  rehearsal:{sourceState:'4'.repeat(64),copyIdentity:{name:p.copy,clusterDigest:'2'.repeat(64),oid:'19001',owner:'postgres'}}};
 const saved={request,report,backupKey:'kingdom-releases/'+p.sha+'/'+p.jobId+'/realm.dump.age'};
 const archive={saved,manifestDigest:hash(JSON.stringify(saved))};
 const target={runningTargetDigest:'5'.repeat(64),rollbackSourceDigest:'6'.repeat(64)};
 const verification={artifactZipSha256:'7'.repeat(64),zipBytes:121000,sourceSha:p.sha,jobId:p.jobId,recipient,
  ciphertextSha256:report.backup.encryptedSha256,ciphertextBytes:ciphertext.length,plaintextSha256:p.backupSha256,plaintextBytes:120000,pgRestore:'pg_restore (PostgreSQL) 18.7'};
 const input={runId:'123',attempt:'1',artifactId:'1234',receiptId:'1235',verification};
 const recovery={id:input.artifactId,digest:'sha256:'+verification.artifactZipSha256,bytes:verification.zipBytes};
 const imageBinding={artifactId:image.artifactId,artifactDigest:image.artifactDigest,definitionDigest:image.definitionDigest,
  manifestDigest:image.candidate.manifestDigest,configDigest:image.candidate.configDigest,reference:image.candidate.reference};
 const receipt={protocol:'kingdom-image-rehearsal-v1',repository:'catillatio/test',branch:'release/production',runId:input.runId,attempt:input.attempt,sha:p.sha,
  createdAt:request.createdAt,jobId:p.jobId,manifestDigest:archive.manifestDigest,archive:recovery,image:imageBinding,targetDigest:target.runningTargetDigest,rollbackSourceDigest:target.rollbackSourceDigest,
  recoveryTargetDigest:hash(JSON.stringify({databases:[ids[3],ids[5]],bucket:'fixture-backup',region:'auto',pathStyle:'false',endpoint:backupOrigin}))};
 env.KINGDOM_REHEARSAL=JSON.stringify(input);
 return {p,input,receipt,target,archive,ciphertext,env,settings,image,check:{selection:{input,recovery},image,target,archive,settings,env,actualCandidate:p.candidateDigest,now}};
}

test('one approved image rehearsal binds the owner archive, original time and exact recovery identity',()=>{
 const f=fixture();
 const result=checkRehearsal({...f.check,encoded:signProof(f.receipt,privateKey)});
 assert.equal(result.expiresAt,rehearsalDeadline(f.receipt.createdAt));
 assert.deepEqual(result.proof.copyIdentity,f.archive.saved.report.rehearsal.copyIdentity);
 const last=f.receipt.createdAt;
 assert.throws(()=>checkRehearsal({...f.check,now:rehearsalDeadline(last)-readinessWindowMs,encoded:signProof(f.receipt,privateKey)}),/freshness/);
 const long={...f.p,issuedAt:new Date(now).toISOString(),expiresAt:new Date(now+3600001).toISOString(),rehearsal:result.proof};
 assert.throws(()=>verifyProof(signProof(long,privateKey),pem,runtimeEnv(),f.p.candidateDigest,{now,imageIdentity:f.image.candidate.identity}),/stale/);
 long.expiresAt=new Date(now+3600000).toISOString();
 assert.deepEqual(verifyProof(signProof(long,privateKey),pem,runtimeEnv(),f.p.candidateDigest,{now,imageIdentity:f.image.candidate.identity}).rehearsal,result.proof);
});

test('application admission only allows existing CSS and a fresh signed exact-image database read',()=>{
 const css='M\0knights-reforged/public/styles.css\0';
 checkApplicationDiff(css);
 for(const diff of ['',css+'M\0knights-reforged/src/auth.ts\0',css+'M\0knights-reforged/src/commands.ts\0',
  'T\0knights-reforged/public/styles.css\0',css+'M\0knights-reforged/deployment/migrate.mjs\0',css+'A\0knights-reforged/migrations/056.sql\0'])assert.throws(()=>checkApplicationDiff(diff));
 const p=proof(),env={...runtimeEnv(),KINGDOM_RESTORE_TEST_DATABASE:''},baselineSha='c'.repeat(40);
 const stamp=ms=>new Date(now+ms).toISOString();
 const release={...p,protocol:applicationProofProtocol,issuedAt:stamp(0),expiresAt:stamp(20000),
  application:{baselineSha,baselineImage:p.image.candidate.reference.replace(p.image.candidate.manifestDigest,'sha256:'+'e'.repeat(64)),schemaDigest:'7'.repeat(64),
   snapshot:{id:ids[0],volumeId:ids[1],volumeInstanceId:ids[2],serviceId:ids[3],createdAt:stamp(-30000),expiresAt:stamp(4*24*3600_000)},
   recovery:{createdAt:stamp(-120000),sourceState:'4'.repeat(64),sourceClusterDigest:'5'.repeat(64),preservationSha256:'6'.repeat(64),
    archiveZipSha256:'8'.repeat(64),archiveId:'31',authenticationArtifactId:'32'}}};
 const verify=(value,target=env,at=now)=>verifyProof(signProof(value,privateKey),pem,target,p.candidateDigest,{now:at,imageIdentity:p.image.candidate.identity});
 assert.equal(verify(release).application.schemaDigest,'7'.repeat(64));
 assert.throws(()=>verify(release,{...env,KINGDOM_RESTORE_TEST_DATABASE:p.copy}));
 assert.throws(()=>verify(release,env,now+20000));
 for(const change of [x=>{x.image.candidate.manifestDigest='sha256:'+'9'.repeat(64);},
  x=>{x.application.snapshot.createdAt=stamp(-60*60000);},x=>{x.application.snapshot.expiresAt=stamp(3600_000);},
  x=>{x.application.recovery.createdAt=stamp(-31*24*3600_000);},x=>{x.application.baselineImage=x.image.candidate.reference;},
  x=>{x.application.schemaDigest='incorrect';},x=>{x.rehearsal={};}]){
  const changed=structuredClone(release);change(changed);assert.throws(()=>verify(changed));
 }
});

test('Gabe logical backup proof binds the reviewed rollback, current epoch, recipient and retention',()=>{
 const p=proof(),env={...runtimeEnv(),KINGDOM_RESTORE_TEST_DATABASE:''};
 const stamp=ms=>new Date(now+ms).toISOString(),hour=3600_000;
 const baselineSha='d5e33acd299b1b166b2f1951a148aa14028e8ce6';
 const sourceState='4'.repeat(64),sourceClusterDigest='5'.repeat(64),recipient='age1'+'a'.repeat(58);
 const release={...p,protocol:applicationProofProtocol,issuedAt:stamp(0),expiresAt:stamp(20_000),
  application:{profile:gabeRecoveryProfile,baselineSha,schemaDigest:'7'.repeat(64),
   baselineImage:p.image.candidate.reference.replace(p.image.candidate.manifestDigest,'sha256:'+'e'.repeat(64)),
   recovery:{createdAt:stamp(-120_000),sourceState,sourceClusterDigest,recipient,preservationSha256:'6'.repeat(64),
    archiveZipSha256:'8'.repeat(64),archiveId:'31',authenticationArtifactId:'32'},
   logical:{backupArtifactId:'33',backupArtifactDigest:'sha256:'+'9'.repeat(64),jobId:'gh_789_1_'+'a'.repeat(32),
    capturedAt:stamp(-30_000),expiresAt:stamp(96*hour),sourceState,sourceClusterDigest,recipient,
    plaintextSha256:'a'.repeat(64),ciphertextSha256:'b'.repeat(64),plaintextBytes:120_000,ciphertextBytes:120_400}}};
 const verify=(value,target=env)=>verifyProof(signProof(value,privateKey),pem,target,p.candidateDigest,{now,imageIdentity:p.image.candidate.identity});
 assert.deepEqual(verify(release).application,release.application);
 const successor=structuredClone(release);
 successor.application.baselineSha='07fa12a1eff5fba5888756f8eedec66c90c1c505';
 successor.application.baselineImage='ghcr.io/catillatio/kingdom-come-deploy-canary@sha256:bb4321411313fa0e5ae34c41fce0c03b938141123b5753228511236bcaa584a8';
 assert.deepEqual(verify(successor).application,successor.application);
 for(const change of [
  x=>{x.baselineSha='c'.repeat(40);},x=>{x.profile='unreviewed';},x=>{x.snapshot={};},
  x=>{x.logical.backupArtifactId=x.recovery.archiveId;},x=>{x.logical.backupArtifactDigest='9'.repeat(64);},
  x=>{x.logical.jobId=x.logical.jobId.replace('_1_','_2_');},x=>{x.logical.ciphertextBytes=x.logical.plaintextBytes;},
  x=>{x.logical.sourceClusterDigest='0'.repeat(64);},x=>{x.logical.sourceState='0'.repeat(64);},
  x=>{x.logical.recipient='age1'+'b'.repeat(58);},x=>{x.logical.capturedAt=stamp(1000);},
  x=>{x.logical.capturedAt=stamp(-hour);},x=>{x.logical.expiresAt=stamp(72*hour+19_999);},
  x=>{x.recovery.createdAt=stamp(-20_000);},x=>{x.recovery.createdAt=stamp(-31*24*hour);}
 ]){
  const changed=structuredClone(release);change(changed.application);assert.throws(()=>verify(changed));
 }
 assert.throws(()=>verify(release,{...env,KINGDOM_BACKUP_RECIPIENT:'age1'+'b'.repeat(58)}));
 assert.throws(()=>verify(release,{...env,KINGDOM_RESTORE_TEST_DATABASE:p.copy}));
 assert.throws(()=>checkGabeTree('c'.repeat(40),Buffer.from('changed\0')),/rollback source/);
 assert.throws(()=>checkGabeTree(baselineSha,Buffer.from('changed\0')),/product changed/);
 assert.throws(()=>checkGabeTree(baselineSha,'changed\0'));
});

test('image, rollback, source and owner archive drift each reject a signed rehearsal',()=>{
 const mutations=[
  f=>{f.image.candidate.configDigest='sha256:'+'9'.repeat(64);},
  f=>{f.image.artifactId='999';},f=>{f.target.rollbackSourceDigest='9'.repeat(64);},
  f=>{f.target.runningTargetDigest='9'.repeat(64);},f=>{f.settings.sourceDatabase='other';},
  f=>{f.env.KINGDOM_BACKUP_BUCKET='different-backup';},f=>{f.env.RAILWAY_VERIFY_PG_SERVICE_ID=ids[4];},
  f=>{f.settings.environmentId=ids[5];},f=>{f.env.KINGDOM_BACKUP_RECIPIENT='age1'+'b'.repeat(58);},
  f=>{f.archive.manifestDigest='9'.repeat(64);},f=>{f.archive.saved.report.rehearsal.copyIdentity.clusterDigest='9'.repeat(64);},
  f=>{f.input.verification.plaintextSha256='9'.repeat(64);},f=>{f.input.verification.pgRestore='pg_restore (PostgreSQL) 17.7';},
  f=>{f.input.verification.zipBytes+=1;},f=>{f.input.attempt='2';}
 ];
 for(const change of mutations){const f=fixture(),encoded=signProof(f.receipt,privateKey);change(f);assert.throws(()=>checkRehearsal({...f.check,encoded}));}
 const f=fixture(),other=generateKeyPairSync('ed25519').privateKey;
 assert.throws(()=>checkRehearsal({...f.check,encoded:signProof(f.receipt,other)}),/signature/);
});

test('the artifact, exact workflow attempt, current protected head and owner dispatch come from authenticated metadata',async()=>{
 const f=fixture();
 function provider(change=()=>{}){
  return async(url,opts)=>{
   assert.equal(new URL(url).hostname,'api.github.com');assert.equal(opts.redirect,'error');
   const repo={full_name:'catillatio/test',id:77},run={id:123,run_attempt:1,path:'.github/workflows/production-release.yml',event:'workflow_dispatch',
    head_branch:'release/production',head_sha:f.p.sha,repository:repo,head_repository:repo,status:'completed',conclusion:'success'};
   const metadata={expired:false,workflow_run:{id:123,head_sha:f.p.sha,repository_id:77,head_repository_id:77}};
   const path=new URL(url).pathname;
   const result=path.includes('/branches/')?{protected:true,commit:{sha:f.p.sha}}:path.includes('/runs/')?run:
    path.endsWith('1234')?{...metadata,id:1234,digest:'sha256:'+f.input.verification.artifactZipSha256,size_in_bytes:121000,name:'kingdom-recovery-123-1'}:
    {...metadata,id:1235,digest:'sha256:'+'0'.repeat(64),size_in_bytes:5000,name:'kingdom-rehearsal-123-1'};
   change(path,result);return Response.json(result);
  };
 }
 const selected=await selectRehearsal(f.env,provider());
 assert.equal(selected.recovery.id,'1234');assert.equal(selected.eligibility.id,'1235');
 for(const change of [
  (path,r)=>{if(path.includes('/branches/'))r.commit.sha='9'.repeat(40);},
  (path,r)=>{if(path.includes('/attempts/'))r.conclusion='failure';},
  (path,r)=>{if(path.endsWith('/runs/123'))r.run_attempt=2;},
  (path,r)=>{if(path.endsWith('1234'))r.name='kingdom-release-verification-123-1';},
  (path,r)=>{if(path.endsWith('1235'))r.expired=true;},
  (path,r)=>{if(path.endsWith('1234'))r.workflow_run.head_repository_id=78;}
 ])await assert.rejects(selectRehearsal(f.env,provider(change)));
 for(const env of [{GITHUB_ACTOR:'stranger'},{GITHUB_TRIGGERING_ACTOR:'stranger'},{GITHUB_RUN_ATTEMPT:'2'},{KINGDOM_IMAGE_PROMOTE:'false'},{KINGDOM_IMAGE_OPERATION:'release'}])
  assert.throws(()=>reuseInputs({...f.env,...env}));
});

test('the independently downloaded ciphertext is checked before it becomes evidence',async t=>{
 const f=fixture(),folder=await mkdtemp(join(tmpdir(),'rehearsal-'));
 t.after(()=>rm(folder,{recursive:true,force:true}));
 await writeFile(join(folder,'backup-manifest.json'),JSON.stringify(f.archive.saved));
 const file=join(folder,'realm.dump.age');await writeFile(file,f.ciphertext);
 assert.deepEqual(await readRehearsalArchive(folder),f.archive);
 f.ciphertext[0]^=255;await writeFile(file,f.ciphertext);
 await assert.rejects(readRehearsalArchive(folder));
});

test('the native verifier accepts selectors only for a separate read-only protected run',()=>{
 const f=fixture(),{verification,...selectors}=f.input;
 const env={...f.env,KINGDOM_IMAGE_OPERATION:'archive-verify',KINGDOM_IMAGE_PROMOTE:'false',KINGDOM_RECORD_REHEARSAL:'false',KINGDOM_REHEARSAL:JSON.stringify(selectors)};
 assert.deepEqual(archiveInputs(env),selectors);
 for(const changed of [{GITHUB_REF:'refs/heads/main'},{GITHUB_EVENT_NAME:'push'},{GITHUB_RUN_ATTEMPT:'2'},{GITHUB_RUN_ID:selectors.runId},
  {KINGDOM_IMAGE_PROMOTE:'true'},{KINGDOM_RECORD_REHEARSAL:'true'},{KINGDOM_IMAGE_OPERATION:'image-release'},{KINGDOM_EXPECTED_RECIPIENT:f.input.verification.recipient},
  {KINGDOM_REHEARSAL:JSON.stringify(f.input)},{KINGDOM_REHEARSAL:JSON.stringify({...selectors,receiptId:selectors.artifactId})}]){
  assert.throws(()=>archiveInputs({...env,...changed}));
 }
});

test('recovery archive authentication accepts a historical seal-only failure and cannot select promotion',async()=>{
 const {env:base,input,p}=fixture();
 const {runId,attempt,artifactId}=input, sourceSha=p.sha, verifierSha='b'.repeat(40);
 const selectors={runId,attempt,artifactId,sourceSha};
 const env={...base,GITHUB_SHA:verifierSha,KINGDOM_IMAGE_OPERATION:'archive-authenticate',KINGDOM_IMAGE_PROMOTE:'false',
  KINGDOM_RECORD_REHEARSAL:'false',KINGDOM_REHEARSAL:JSON.stringify(selectors)};
 assert.deepEqual(recoveryArchiveInputs(env),selectors);
 assert.throws(()=>archiveInputs(env));
 assert.throws(()=>reuseInputs({...env,KINGDOM_IMAGE_OPERATION:'image-release',KINGDOM_IMAGE_PROMOTE:'true'}));
 for(const changes of [{KINGDOM_IMAGE_PROMOTE:'true'},{KINGDOM_RECORD_REHEARSAL:'true'},{KINGDOM_EXPECTED_RECIPIENT:'age1'+'q'.repeat(58)},
  {KINGDOM_REHEARSAL:JSON.stringify({...selectors,receiptId:input.receiptId})}])assert.throws(()=>recoveryArchiveInputs({...env,...changes}));

 const steps=(names,conclusion)=>names.map(name=>({name,conclusion,status:'completed'}));
 const safetyChecks=['Verify protected branch, owner approval rule and successful exact-commit checks','Validate owner rehearsal reuse intent'];
 const recoveryChecks=['Authorize image release inside the protected production environment',
  'Authenticate retained exact-image candidate and registry before recovery','Verify game target and empty staging before recovery without signing credentials',
  'Run private backup and isolated restored-copy job; independently export encrypted recovery','Retain encrypted recovery backup before any deployment',
  'Verify exact uploaded recovery receipt is visible through authenticated GitHub API','Independently download and verify retained recovery artifact'];
 const seal='Seal successful image rehearsal eligibility';
 const promotion=['Promote only after every backup gate; verify health and saved realm','Promote the exact image from the separately approved rehearsal'];
 const skipped=['Retain signed image rehearsal eligibility receipt',...promotion];
 function provider(change=()=>{}){
  const repo={id:1422842538,full_name:'catillatio/test'};
  const run={id:123,run_attempt:1,path:'.github/workflows/production-release.yml',event:'workflow_dispatch',
   head_branch:'release/production',head_sha:sourceSha,repository:repo,head_repository:repo,status:'completed',conclusion:'failure'};
  const executions={head_sha:sourceSha,status:'completed',run_attempt:1,run_id:123};
  const release={...executions,name:'release',conclusion:'failure',steps:[...steps(recoveryChecks,'success'),...steps([seal],'failure'),...steps(skipped,'skipped')]};
  const jobs={total_count:2,jobs:[{...executions,name:'safety',conclusion:'success',steps:steps(safetyChecks,'success')},release]};
  const artifact={id:1234,name:'kingdom-recovery-123-1',expired:false,digest:'sha256:'+'7'.repeat(64),size_in_bytes:121000,
   workflow_run:{id:123,head_sha:sourceSha,repository_id:repo.id,head_repository_id:repo.id}};
  const head={protected:true,commit:{sha:verifierSha}};
  const attemptRun=structuredClone(run);
  change({head,run,attemptRun,jobs,release,artifact});
  return async url=>{
   const path=new URL(url).pathname;
   if(path.endsWith('/jobs'))return Response.json(jobs);
   if(path.endsWith('/attempts/1'))return Response.json(attemptRun);
   if(path.endsWith('/runs/123'))return Response.json(run);
   if(path.endsWith('/artifacts/1234'))return Response.json(artifact);
   if(path.includes('/branches/'))return Response.json(head);
   assert.fail('Unexpected provenance endpoint');
  };
 }
 assert.equal((await selectRecoveryArchive(env,provider())).recovery.id,artifactId);
 for(const change of [
  ({head})=>{head.commit.sha=sourceSha;},({attemptRun})=>{attemptRun.head_sha=verifierSha;},
  ({release})=>{release.run_attempt=2;},({release})=>{release.steps.find(step=>step.name===recoveryChecks.at(-1)).conclusion='failure';},
  ({release})=>{release.steps.find(step=>step.name===promotion[0]).conclusion='success';},
  ({artifact})=>{artifact.expired=true;},({artifact})=>{artifact.workflow_run.head_repository_id=99;},
  ({artifact})=>{artifact.digest='0'.repeat(64);},({run})=>{run.path='.github/workflows/other.yml';}
 ])await assert.rejects(selectRecoveryArchive(env,provider(change)));
});

test('a replacement recipient can be checked before rotation only in a separate protected read-only run',()=>{
 const f=fixture(), proposed='age1'+'q'.repeat(58);
 const env={...f.env,KINGDOM_IMAGE_OPERATION:'archive-verify',KINGDOM_IMAGE_PROMOTE:'false',KINGDOM_RECORD_REHEARSAL:'false',KINGDOM_REHEARSAL:'',
  KINGDOM_EXPECTED_RECIPIENT:proposed,KINGDOM_BACKUP_RECIPIENT:f.input.verification.recipient,KINGDOM_BACKUP_KEY_VERIFIED:'false'};
 assert.equal(recipientInputs(env),proposed);
 for(const changed of [{GITHUB_REF:'refs/heads/main'},{GITHUB_EVENT_NAME:'push'},{GITHUB_RUN_ATTEMPT:'2'},
  {KINGDOM_IMAGE_OPERATION:'image-release'},{KINGDOM_IMAGE_PROMOTE:'true'},{KINGDOM_RECORD_REHEARSAL:'true'},
  {KINGDOM_REHEARSAL:JSON.stringify(f.input)},{KINGDOM_BACKUP_KEY_VERIFIED:'true'},{KINGDOM_BACKUP_RECIPIENT:proposed},
  {KINGDOM_EXPECTED_RECIPIENT:'invalid'},{KINGDOM_EXPECTED_RECIPIENT:''}]){
  assert.throws(()=>recipientInputs({...env,...changed}));
 }
});

test('native verification rejects an incompatible signed archive or an expired rehearsal before downloading',()=>{
 const f=fixture(),selection=f.check.selection;
 const cutoff=rehearsalDeadline(f.receipt.createdAt)-readinessWindowMs;
 assert.equal(archiveVerificationDeadline(signProof(f.receipt,privateKey),pem,selection,f.p.sha,now).cutoff,cutoff);
 for(const changed of [{sha:'9'.repeat(40)},{attempt:'2'},{archive:{...f.receipt.archive,bytes:1}},{archive:{...f.receipt.archive,digest:'sha256:'+'9'.repeat(64)}},
  {image:{manifestDigest:'unexpected'}},{createdAt:new Date(now+1000).toISOString()}]){
  const receipt=signProof({...f.receipt,...changed},privateKey);
  assert.throws(()=>archiveVerificationDeadline(receipt,pem,selection,f.p.sha,now));
 }
 assert.throws(()=>archiveVerificationDeadline(signProof(f.receipt,privateKey),pem,selection,f.p.sha,cutoff),/window.*closed/);
});

test('raw ZIP retrieval follows only a trusted authenticated storage redirect without forwarding the token',async()=>{
 const {env}=fixture();
 const storage='https://productionresultssa15.blob.core.windows.net/path?temporary=fixture';
 const fetcher=location=>async(url,options)=>{
  assert.equal(url,'https://api.github.com/repos/catillatio/test/actions/artifacts/1234/zip');
  assert.equal(options.redirect,'manual');
  assert.equal(options.headers.authorization,'Bearer synthetic');
  return Response.redirect(location);
 };
 assert.equal(await archiveDownloadURL(env,'1234',fetcher(storage)),storage);
 for(const url of ['http://productionresultssa15.blob.core.windows.net/path','https://evil.example/path',
  'https://productionresultssa15.blob.core.windows.net.evil.example/path']){
  await assert.rejects(archiveDownloadURL(env,'1234',fetcher(url)));
 }
 await assert.rejects(archiveDownloadURL(env,'1234',async()=>new Response('',{status:403})));
});

test('only the read-only Production verifier step receives the temporary recovery key',async()=>{
 const workflow=await readFile(new URL('../../.github/workflows/production-release.yml',import.meta.url),'utf8');
 const [,job]=workflow.split(/\n  archive-verify:\n|\n  registrar-config:\n/);
 assert.match(job,/if: \(inputs\.operation == 'archive-verify' \|\| inputs\.operation == 'archive-authenticate'\) && !inputs\.promote && !inputs\.record_rehearsal/);
 assert.match(job,/environment: production/);
 assert.match(job,/permissions:\n      contents: read\n      actions: read\n    env:/);
 assert.deepEqual(workflow.match(/secrets\.KINGDOM_OWNER_AGE_IDENTITY/g),['secrets.KINGDOM_OWNER_AGE_IDENTITY']);
 assert.doesNotMatch(job,/RAILWAY_TOKEN|KINGDOM_.*(?:SIGNING_KEY|ACCESS_KEY|REGISTRY_READ_TOKEN)|run\.mjs (?:prepare|promote|application)/);
 assert.equal(job.match(/uses: actions\/upload-artifact@/g)?.length,1);
 assert.match(job,/Retain independent recovery authentication receipt\n        if: inputs\.operation == 'archive-authenticate'/);
 assert.match(job,/path: \$\{\{ runner\.temp \}\}\/native-rehearsal\/recovery-authentication\.json/);
 const verify=job.split('      - name: Check the proposed recipient or verify the exact archive with PostgreSQL 18')[1].split('\n      - name:')[0];
 assert.match(verify,/^          KINGDOM_OWNER_AGE_IDENTITY: \$\{\{ secrets\.KINGDOM_OWNER_AGE_IDENTITY \}\}$/m);
 assert.match(verify,/\/usr\/lib\/postgresql\/18\/bin\/pg_restore/);
 assert.doesNotMatch(verify,/GH_TOKEN|github\.token/);
 assert.match(verify,/--recipient-only "\$KINGDOM_EXPECTED_RECIPIENT"/);
 for(const name of ['Select the exact protected recovery evidence and check runner scratch','Download the authenticated exact raw ZIP']){
  assert.ok(job.includes(`      - name: ${name}\n        if: inputs.expected_recipient == ''`));
 }
 assert.match(job,/Download only the signed rehearsal eligibility receipt\n        if: inputs\.operation == 'archive-verify' && inputs\.expected_recipient == ''/);
 assert.match(verify,/\bproof=\(--recovery-only\)/);
});

test('the recipient verifier accepts identity-file framing and reports only nonsecret failure labels',async t=>{
 const folder=await mkdtemp(join(tmpdir(),'rehearsal-recipient-'));
 t.after(()=>rm(folder,{recursive:true,force:true}));
 const verifier=fileURLToPath(new URL('../deployment/release/verify-backup.py',import.meta.url));
 // Stub the native executable in CI. The mock identity is a shape-only test value.
 const identity='AGE-SECRET-KEY-1'+'A'.repeat(58);
 const expected='age1'+'q'.repeat(58),different='age1'+'z'.repeat(58);
 const native=join(folder,'age-keygen'),rejected=join(folder,'age-keygen-reject'),invalid=join(folder,'age-keygen-invalid');
 await writeFile(native,`#!/usr/bin/python3
import os, sys
from pathlib import Path
assert sys.argv[1] == "-y" and sys.argv[2].startswith("/proc/self/fd/")
assert "KINGDOM_OWNER_AGE_IDENTITY" not in os.environ
assert Path(sys.argv[2]).read_text() == ${JSON.stringify(identity+'\n')}
print(${JSON.stringify(expected)})
`,{mode:0o700});
 await writeFile(rejected,'#!/usr/bin/python3\nimport sys\nprint("native error detail", file=sys.stderr)\nsys.exit(1)\n',{mode:0o700});
 await writeFile(invalid,'#!/usr/bin/python3\nprint("unexpected native output")\n',{mode:0o700});
 const run=(value,recipient=expected,executable=native)=>spawnSync('python3',[verifier,'--recipient-only',recipient,'--age-keygen',executable],{
  env:{PATH:process.env.PATH,...(value===null?{}:{KINGDOM_OWNER_AGE_IDENTITY:value})},encoding:'utf8',timeout:10000
 });
 for(const value of [identity,identity+'\r\n','\ufeff# age identity\r\n'+identity+'\r\n']){
  const result=run(value);
  assert.deepEqual([result.status,result.stdout,result.stderr],[0,expected+'\n','']);
 }
 for(const [value,recipient,executable,label] of [
  [null,expected,native,'IDENTITY_NOT_BOUND'],['',expected,native,'IDENTITY_NOT_BOUND'],
  [expected,expected,native,'IDENTITY_IS_PUBLIC_RECIPIENT'],[identity+'\\n',expected,native,'IDENTITY_LITERAL_NEWLINE'],
  [identity+'\n'+identity,expected,native,'IDENTITY_FORMAT_INVALID'],[identity,expected,rejected,'NATIVE_AGE_REJECTED'],
  [identity,expected,invalid,'NATIVE_AGE_OUTPUT_INVALID'],[identity,expected,join(folder,'missing'),'NATIVE_AGE_UNAVAILABLE'],
  [identity,different,native,'RECIPIENT_MISMATCH'],[identity,'invalid-recipient',native,'RECIPIENT_FORMAT_INVALID'],
 ]){
  const result=run(value,recipient,executable);
  assert.deepEqual([result.status,result.stdout,result.stderr],[1,'',`VERIFICATION_FAILED ${label}\n`]);
 }
});

test('only an explicit protected non-promoting image rehearsal seals independently verified evidence',async t=>{
 const f=fixture(),root=await mkdtemp(join(tmpdir(),'rehearsal-seal-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const folder=join(root,'verified-backup');await mkdir(folder);
 const workflow=await readFile(new URL('../../.github/workflows/production-release.yml',import.meta.url),'utf8');
 const seal=workflow.split('      - name: Seal successful image rehearsal eligibility\n')[1].split('\n      - name:')[0];
 const imageFlagBound=/^          KINGDOM_GAME_IMAGE_ENABLED: \$\{\{ vars\.KINGDOM_GAME_IMAGE_ENABLED \}\}$/m.test(seal);
 const env={...f.env,RUNNER_TEMP:root,GITHUB_RUN_ID:'123',KINGDOM_IMAGE_PROMOTE:'false',KINGDOM_REHEARSAL:'',KINGDOM_RECORD_REHEARSAL:'true',
  KINGDOM_GAME_IMAGE_ENABLED:imageFlagBound?f.env.KINGDOM_GAME_IMAGE_ENABLED:undefined,
  KINGDOM_RELEASE_ENABLED:'true',KINGDOM_RAILWAY_AUTODEPLOY_DISABLED:'true',KINGDOM_RELEASE_TRANSPORT:'private-job-v2',
  KINGDOM_PRODUCTION_ORIGIN:f.settings.origin,KINGDOM_DATABASE_HOST:f.settings.sourceHost,KINGDOM_DATABASE_NAME:f.settings.sourceDatabase,
  KINGDOM_RESTORE_DATABASE_HOST:f.settings.restoreHost,KINGDOM_RECOVERY_ARTIFACT_ID:f.input.artifactId,KINGDOM_RECOVERY_ARTIFACT_DIGEST:f.receipt.archive.digest,
  RAILWAY_PROJECT_ID:f.settings.projectId,RAILWAY_ENVIRONMENT_ID:f.settings.environmentId,RAILWAY_GAME_SERVICE_ID:f.settings.gameServiceId,
  RAILWAY_RELEASE_WORKER_SERVICE_ID:f.settings.workerServiceId};
 assert.equal(recordsRehearsal({...env,KINGDOM_RECORD_REHEARSAL:'false'}),false);
 for(const overrides of [{KINGDOM_IMAGE_PROMOTE:'true'},{KINGDOM_IMAGE_OPERATION:'release'},{KINGDOM_REHEARSAL:JSON.stringify(f.input)}])
  assert.throws(()=>recordsRehearsal({...env,...overrides}));
 const actual=await candidateDigest();
 f.archive.saved.request.candidateDigest=actual;f.archive.saved.report.candidateDigest=actual;
 await writeFile(join(folder,'backup-manifest.json'),JSON.stringify(f.archive.saved));
 await writeFile(join(folder,'realm.dump.age'),f.ciphertext);
 await writeFile(join(root,'verified-image-candidate.json'),JSON.stringify(f.image));
 await writeFile(join(root,'verified-image-target.json'),JSON.stringify({...f.target,sha:f.receipt.sha,jobId:'gh_123_1',definitionDigest:f.image.definitionDigest}));
 const fetcher=async url=>Response.json(url.includes('/branches/')?{protected:true,commit:{sha:f.p.sha}}:
  {total_count:1,artifacts:[{id:1234,name:'kingdom-recovery-123-1',expired:false,size_in_bytes:121000,digest:f.receipt.archive.digest,
   workflow_run:{id:123,head_sha:f.p.sha}}]});
 const receipt=await makeReceipt(env,{fetcher,now:()=>now});
 assert.deepEqual(receipt.archive,f.receipt.archive);
 assert.equal(receipt.manifestDigest,hash(JSON.stringify(f.archive.saved)));
 await assert.rejects(makeReceipt({...env,KINGDOM_GAME_IMAGE_ENABLED:'false'},{fetcher,now:()=>now}),{code:'ERR_ASSERTION',actual:'false',expected:'true'});
 await assert.rejects(makeReceipt(env,{fetcher,now:()=>rehearsalDeadline(receipt.createdAt)-readinessWindowMs}));
});

test('only one conditional promotion claim can be created, even by another approved run',async()=>{
 let claimed=false;
 const client={send:async command=>{
  assert.equal(command.input.IfNoneMatch,'*');
  if(claimed)throw Error('412');
  claimed=true;return {$metadata:{httpStatusCode:200}};
 }};
 const key='kingdom-releases/'+'a'.repeat(40)+'/gh_123_1_'+'a'.repeat(32)+'/promotion-claim.json';
 await claimRehearsal(client,'fixture',key,{attempt:'gh_456_1'});
 await assert.rejects(claimRehearsal(client,'fixture',key,{attempt:'gh_457_1'}),/412/);
 await assert.rejects(claimRehearsal(client,'fixture',key.replace('promotion-claim.json','realm.dump.age'),{}));
});

test('reuse cannot run prepare, retains the separate protected approval and uses the original archive',async()=>{
 const workflow=await readFile(new URL('../../.github/workflows/production-release.yml',import.meta.url),'utf8');
 const release=workflow.split('\n  release:\n')[1];
 assert.match(release,/^    environment: production$/m);
 assert.match(release,/id: prepare\n        if: inputs.rehearsal == ''/);
 assert.match(release,/artifact-ids: \$\{\{ steps.reuse.outputs.archive_id \}\}/);
 assert.match(release,/run-id: \$\{\{ steps.reuse.outputs.run_id \}\}/);
 assert.match(release,/Promote the exact image from the separately approved rehearsal\n        if: inputs.promote && inputs.rehearsal != ''\n(?:        #[^\n]*\n)*        timeout-minutes: 65/);
});

test('the protected workflow separates application promotion from every restore route',async()=>{
 const workflow=await readFile(new URL('../../.github/workflows/production-release.yml',import.meta.url),'utf8');
 const release=workflow.split('\n  release:\n')[1];
 assert.match(release,/^    environment: production$/m);
 assert.match(release,/id: prepare\n        if: inputs\.rehearsal == '' && inputs\.application_only == ''/);
 assert.match(release,/Promote only after every backup gate; verify health and saved realm\n        if: inputs\.promote && inputs\.rehearsal == '' && inputs\.application_only == ''/);
 const application=release.split('      - name: Promote a compatible application image')[1].split('\n      - ')[0];
 for(const key of ['GH_TOKEN','KINGDOM_GAME_IMAGE_ENABLED','RAILWAY_TOKEN','KINGDOM_RELEASE_SIGNING_KEY','KINGDOM_IMAGE_REGISTRY_READ_TOKEN'])assert.match(application,new RegExp('^          '+key+':','m'));
 assert.doesNotMatch(application,/KINGDOM_BACKUP_(?:ACCESS_KEY|SECRET_ACCESS_KEY)|KINGDOM_OWNER_AGE_IDENTITY/);
 assert.match(application,/run\.mjs application/);
 assert.match(application,/if: inputs\.promote && inputs\.application_only != ''/);
 assert.doesNotMatch(application,/steps\.backup\.outputs/);
 const logical=release.split('      - name: Take and independently export the fresh Gabe logical backup')[1].split('\n      - ')[0];
 assert.match(logical,/if: "!inputs\.promote && inputs\.application_only != '' && fromJSON\(inputs\.application_only\)\.profile == 'gabe-recovery-v1'"/);
 assert.doesNotMatch(logical,/KINGDOM_RELEASE_SIGNING_KEY|KINGDOM_OWNER_AGE_IDENTITY/);
 assert.match(logical,/run\.mjs logical/);
 const selection=release.split('      - name: Select the separate protected logical backup')[1].split('\n      - ')[0];
 assert.match(selection,/await readProtectedLogical\(logical,process\.env\)/);
 const download=release.split('      - name: Fetch the immutable logical backup for the separate production approval')[1].split('\n      - ')[0];
 assert.match(download,/artifact-ids: \$\{\{ steps\.logical\.outputs\.artifact-id \}\}/);
 assert.match(download,/run-id: \$\{\{ steps\.logical\.outputs\.run-id \}\}/);
 assert.match(release,/KINGDOM_GABE_ROLLBACK_DEPLOYMENT: \$\{\{ vars\.KINGDOM_GABE_ROLLBACK_DEPLOYMENT \}\}/);
 assert.match(workflow,/Validate owner application-only promotion intent\n        if: inputs\.application_only != ''/);
});
