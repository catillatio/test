import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {test} from 'node:test';
import {applicationBackupQuery,applicationInputs,checkCompatibleChange,readApplicationBackup,readApplicationRecovery,readCompatibleReview,readProtectedLogical} from '../deployment/release/application-authority.mjs';
import {imageRepository} from '../deployment/release/image-policy.mjs';
import {applicationProofProtocol,compatibleApplicationProfile,riskBasedApplicationProfile} from '../deployment/release/application-policy.mjs';
import {captureCorrection,inspectApplicationChange} from '../deployment/release/application-change.mjs';
import {signProof,verifyProof} from '../deployment/release/proof.mjs';
import {proof,runtimeEnv} from './fixtures/release-image.mjs';

const now=()=>Date.parse('2026-12-30T10:00:00.000Z');
const uuid=n=>'00000000-0000-0000-0000-'+String(n).padStart(12,'0');
const sha='a'.repeat(40),baselineSha='b'.repeat(40),originalSha='c'.repeat(40),receiptSha='d'.repeat(40),hex='e'.repeat(64);
const recipient='age1'+'a'.repeat(58),runId='500',receiptRunId='300',receiptArtifactId='301',originalRunId='150',originalArtifactId='151';
const snapshotId=uuid(7),volumeId=uuid(8),volumeInstanceId=uuid(9),postgresId=uuid(10);
const settings={sha,projectId:uuid(1),environmentId:uuid(2),gameServiceId:uuid(3),sourceHost:'postgres.railway.internal',sourceDatabase:'railway'};
const input={baselineSha,baselineImage:imageRepository+'@sha256:'+hex,schemaDigest:hex,receiptRunId,receiptArtifactId,snapshotId,volumeId,volumeInstanceId};
const compatibleInput={...input,profile:compatibleApplicationProfile,baselineDeploymentId:uuid(12),changeDigest:hex,compatibilityDigest:hex,reviewCommentId:'411'};
const env={GITHUB_REPOSITORY:'catillatio/test',GITHUB_REF:'refs/heads/release/production',GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_RUN_ID:runId,
 GITHUB_RUN_ATTEMPT:'1',GITHUB_ACTOR:'owner',GITHUB_TRIGGERING_ACTOR:'owner',KINGDOM_RELEASE_OWNER:'owner',GITHUB_SHA:sha,GH_TOKEN:'synthetic',
 KINGDOM_IMAGE_OPERATION:'image-release',KINGDOM_IMAGE_PROMOTE:'true',KINGDOM_IMAGE_EXCLUSIVE_WINDOW:'true',KINGDOM_REHEARSAL:'',
 KINGDOM_RECORD_REHEARSAL:'false',KINGDOM_IMAGE_INSTALL_REGISTRY_CREDENTIALS:'false',KINGDOM_APPLICATION_ONLY:JSON.stringify(input),
 KINGDOM_BACKUP_RECIPIENT:recipient,RAILWAY_PG_SERVICE_ID:postgresId,RAILWAY_VERIFY_PG_SERVICE_ID:uuid(11)};

test('application-only dispatch is exclusive, owner-authorized, and binds a digest-pinned baseline',()=>{
 assert.equal(applicationInputs({}),null);
 assert.deepEqual(applicationInputs(env),input);
 for(const change of [{GITHUB_TRIGGERING_ACTOR:'other'},{GITHUB_RUN_ATTEMPT:'2'},{GITHUB_REF:'refs/heads/main'},
  {KINGDOM_IMAGE_OPERATION:'archive-authenticate'},{KINGDOM_IMAGE_PROMOTE:'false'},{KINGDOM_IMAGE_EXCLUSIVE_WINDOW:'false'},
  {KINGDOM_REHEARSAL:'{}'},{KINGDOM_RECORD_REHEARSAL:'true'},{KINGDOM_IMAGE_INSTALL_REGISTRY_CREDENTIALS:'true'}]){
  assert.throws(()=>applicationInputs({...env,...change}));
 }
 for(const change of [{baselineImage:imageRepository+':latest'},{receiptRunId:runId},{receiptArtifactId:9007199254740992},
  {snapshotId:'not-a-snapshot'},{unexpected:true}]){
  assert.throws(()=>applicationInputs({...env,KINGDOM_APPLICATION_ONLY:JSON.stringify({...input,...change})}));
 }
 const {snapshotId:oldSnapshot,volumeId:oldVolume,volumeInstanceId:oldInstance,...common}=input;
 const gabe={...common,profile:'gabe-recovery-v1'};
 assert.deepEqual(applicationInputs({...env,KINGDOM_IMAGE_PROMOTE:'false',KINGDOM_APPLICATION_ONLY:JSON.stringify(gabe)}),gabe);
 assert.throws(()=>applicationInputs({...env,KINGDOM_APPLICATION_ONLY:JSON.stringify(gabe)}));
 const promoted={...gabe,logical:{runId:'501',artifactId:'502',artifactDigest:'sha256:'+hex}};
 assert.deepEqual(applicationInputs({...env,KINGDOM_APPLICATION_ONLY:JSON.stringify(promoted)}),promoted);
 for(const invalid of [{...promoted.logical,runId},{...promoted.logical,artifactDigest:hex}]){
  assert.throws(()=>applicationInputs({...env,KINGDOM_APPLICATION_ONLY:JSON.stringify({...promoted,logical:invalid})}));
 }
 assert.throws(()=>applicationInputs({...env,KINGDOM_IMAGE_PROMOTE:'false',KINGDOM_APPLICATION_ONLY:JSON.stringify(promoted)}));
 for(const invalid of [{...input,profile:gabe.profile},{...gabe,profile:'any-auth-change'},common]){
  assert.throws(()=>applicationInputs({...env,KINGDOM_APPLICATION_ONLY:JSON.stringify(invalid)}));
 }
});

test('compatible dispatch binds an owner-reviewed exact ancestry and raw Git delta',async()=>{
 const raw=Buffer.from(':100644 100644 '+sha+' '+baselineSha+' M\0knights-reforged/src/healing.ts\0');
 const change=inspectApplicationChange(raw,baselineSha,sha);
 const reviewed={...compatibleInput,changeDigest:change.digest};
 const dispatch=extra=>applicationInputs({...env,KINGDOM_APPLICATION_ONLY:JSON.stringify(reviewed),...extra});
 assert.deepEqual(dispatch(),reviewed);
 assert.throws(()=>dispatch({KINGDOM_IMAGE_PROMOTE:'false'}));
 assert.throws(()=>dispatch({KINGDOM_APPLICATION_ONLY:JSON.stringify({...reviewed,compatibilityDigest:'missing'})}));
 const history=[];
 const runCommand=async(name,args,options)=>{
  assert.equal(name,'git');history.push(args[0]);
  if(args[0]==='merge-base')assert.deepEqual(args,['merge-base','--is-ancestor',baselineSha,sha]);
  else{
   assert.equal(options.encoding,'buffer');assert.deepEqual(args.slice(-3),[baselineSha,sha,'--']);
   return raw;
  }
 };
 assert.deepEqual(await checkCompatibleChange(reviewed,sha,{runCommand}),change);
 assert.deepEqual(history,['merge-base','diff']);
 await assert.rejects(checkCompatibleChange({...reviewed,changeDigest:hex},sha,{runCommand}),/reviewed deployed-to-candidate diff changed/);
 await assert.rejects(checkCompatibleChange(reviewed,sha,{runCommand:async()=>{throw Error('missing baseline');}}),/missing baseline/);
});

// The exact combined Git delta before rebasing onto the controller. Keep this
// fixture independent of the production commitment and the developer's refs.
const storageDelta=Buffer.from(`:100644 100644 2a8d19d63bf019ced0abd605e4156c8a01db622d 61bc1e798b377bd2ed9c54f0ba73cceff0ce9a71 M	knights-reforged/scripts/ci/test-manifest.json
:100644 100644 da1f12694d88266b7ffd31b227de6db873cf20a4 e575e11de5ec7f21f3a436b2acfbf3ec2d344be3 M	knights-reforged/src/bot-economy.ts
:100644 100644 fd08669460a914f9f0fb7c2c52233a53c385b52e 74a9a51584d67d2d36b26576573ba3054b4b4991 M	knights-reforged/src/combat.ts
:100644 100644 299e96865da2acdef05a946574e3b0cffd82ceba 19192cbfb51ea1cc66d449ad4cfd9f1adee6b6af M	knights-reforged/src/economy.ts
:100644 100644 999425fbe778773e13855d0db57f331c46836739 36aee707583a396d6967f340c919913612786d5b M	knights-reforged/src/estate.ts
:100644 100644 6c0a77c3d3f0a59c03108f39f0c27c59dc6eebf7 19ea44df961e3ff9850a9d5e7c298007014b4299 M	knights-reforged/src/land.ts
:000000 100644 0000000000000000000000000000000000000000 371615ba99ac453a5aaf8a3eb6f7fb75c2421344 A	knights-reforged/tests/land-idle-settlement.test.ts
:100644 100644 9fb9bea87642c8ef054461d2a2e15429b7892d7a f6bddda8a512b617414aa0260b3743c71d3541e9 M	knights-reforged/tests/phase5-bot-combat.test.ts
:100644 100644 7d3c6f0f983f3c5ca85112345d91e30f904f8bb2 0f3260d3fac3e5b6919f19e410301d5834891f9b M	knights-reforged/tests/phase5-bot-economy.test.ts
:100644 100644 7687462589ce128e8580881ca50dd27025ab3012 f0cfb1d89b1f5355aa9f0eab5481ccc2af431adb M	knights-reforged/tests/public-branding.test.mjs
`.replace(/[\t\n]/g,'\0'));

test('the exact Land and NPC rollout requires the reviewed runtime and the signed bootstrap predecessor',async()=>{
 const exactDigest=createHash('sha256').update(`kingdom-application-change-v1\0${baselineSha}\0${sha}\0`).update(storageDelta).digest('hex');
 const release={...compatibleInput,profile:riskBasedApplicationProfile,changeDigest:exactDigest};
 const use=(raw=storageDelta,drift=false)=>async(executable,args)=>{
  assert.equal(executable,'git');
  if(args[0]==='merge-base')assert.deepEqual(args,['merge-base','--is-ancestor',baselineSha,sha]);
  else if(args.includes('--raw')&&args.at(-1)==='--')return raw;
  else{
   assert.deepEqual(args.slice(0,12),['diff','--raw','-z','--no-abbrev','--no-renames','--no-ext-diff','--no-textconv','--no-relative','--ignore-submodules=none',
    '371faede6af7f7cacacb89cee50d39ea7006fdf4',baselineSha,'--']);
   for(const path of ['src','migrations','deployment','rulesets','Dockerfile','package-lock.json'])assert.ok(args.includes(':(top)knights-reforged/'+path));
   assert.deepEqual(args.filter(arg=>arg.includes('exclude')),['application-authority','application-change'].map(n=>':(top,exclude)knights-reforged/deployment/release/'+n+'.mjs'));
   return Buffer.from(Object.entries(captureCorrection).map(([path,oid])=>
    `:100644 100644 ${sha} ${drift?baselineSha:oid} M\0${path}\0`).join(''));
  }
 };
 const expected={digest:exactDigest,classification:'compatible',changedFiles:10};
 assert.deepEqual(await checkCompatibleChange(release,sha,{runCommand:use(),preflight:true}),expected);
 assert.deepEqual(await checkCompatibleChange(release,sha,{runCommand:use(),verifiedBootstrapSha:baselineSha}),expected);
 await assert.rejects(checkCompatibleChange(release,sha,{runCommand:use()}),/signed forward bootstrap/);
 await assert.rejects(checkCompatibleChange(release,sha,{runCommand:use(),verifiedBootstrapSha:originalSha}),/signed forward bootstrap/);
 await assert.rejects(checkCompatibleChange(release,sha,{runCommand:use(storageDelta,true),verifiedBootstrapSha:baselineSha}),/runtime differs/);
 await assert.rejects(checkCompatibleChange({...release,changeDigest:hex},sha,{runCommand:use(),verifiedBootstrapSha:baselineSha}),/reviewed deployed-to-candidate diff changed/);
 await assert.rejects(checkCompatibleChange({...release,profile:compatibleApplicationProfile},sha,{runCommand:use(),verifiedBootstrapSha:baselineSha}),/requires the full release lane/);
 const changed=string=>Buffer.from(string.replace(/[\t\n]/g,'\0'));
 for(const raw of [storageDelta.subarray(storageDelta.indexOf(0,storageDelta.indexOf(0)+1)+1),
  changed(storageDelta.toString().replace(' 19192cb',' 29192cb')),
  changed(storageDelta.toString().replace('100644 100644','100644 100755')),
  Buffer.concat([storageDelta,changed(`:100644 100644 ${sha} ${baselineSha} M\tknights-reforged/public/realm-theme.css\n`)])]){
  await assert.rejects(checkCompatibleChange(release,sha,{runCommand:use(raw),verifiedBootstrapSha:baselineSha}),/requires the full release lane|regular Git blobs/);
 }
});

test('runtime review is the unedited owner-authored record for the exact image pair',async()=>{
 const manifest='sha256:'+'9'.repeat(64),change={digest:hex,classification:'compatible',changedFiles:2};
 const reviewEnv={...env,KINGDOM_IMAGE_MANIFEST_DIGEST:manifest};
 const report={baselineSha,baselineImage:input.baselineImage,baselineDeploymentId:compatibleInput.baselineDeploymentId,candidateSha:sha,
  candidateManifestDigest:manifest,changeDigest:change.digest,classification:change.classification,schemaDigest:hex,testReportSha256:hex,
  results:{databaseContract:'unchanged',requests:'passed',rollback:'passed',bidirectionalPersistence:'passed',overlap:'passed'}};
 const use=(edit=()=>{},review=report,declaredDigest)=>{
  const body='KR_COMPATIBLE_RELEASE_V1\n'+JSON.stringify(review),created_at='2026-12-30T08:00:00Z';
  const comment={id:411,issue_url:'https://api.github.com/repos/catillatio/test/issues/161',author_association:'OWNER',
   user:{login:'owner',type:'User'},created_at,updated_at:created_at,body};
  edit(comment);
  const compatibilityDigest=declaredDigest??createHash('sha256').update(body).digest('hex');
  return readCompatibleReview({...compatibleInput,compatibilityDigest},change,reviewEnv,{fetcher:async url=>{
   assert.equal(url,'https://api.github.com/repos/catillatio/test/issues/comments/411');return Response.json(comment);
  }});
 };
 assert.deepEqual(await use(),report);
 for(const edit of [x=>{x.user.login='other';},x=>{x.updated_at='2026-12-30T08:01:00Z';},x=>{x.author_association='MEMBER';},
  x=>{x.issue_url=x.issue_url.replace('catillatio','wrong');},x=>{x.body+=' ';}])await assert.rejects(use(edit));
 await assert.rejects(use(undefined,report,hex),/reviewed evidence changed/);
 for(const update of [{candidateSha:originalSha},{candidateManifestDigest:'sha256:'+hex},{schemaDigest:'f'.repeat(64)},
  {results:{...report.results,bidirectionalPersistence:'unchanged'}},{results:{...report.results,overlap:'missing'}}]){
  await assert.rejects(use(undefined,{...report,...update}));
 }
});

function nativeBackup(){
 const volume={id:volumeInstanceId,volumeId,serviceId:postgresId,mountPath:'/var/lib/postgresql/data',isPendingDeletion:false};
 const snapshot={id:snapshotId,createdAt:'2026-12-30T09:45:00Z',expiresAt:'2027-01-04T09:45:00.000Z',referencedMB:23291};
 const data={environment:{id:settings.environmentId,projectId:settings.projectId,name:'production',
  volumeInstances:{edges:[{node:volume}],pageInfo:{hasNextPage:false,hasPreviousPage:false}}},
  source:{environmentId:settings.environmentId,serviceId:postgresId},backups:[snapshot]};
 return {data,volume,snapshot};
}

test('native backup must be completed, fresh, retained, and exact to the mounted live PostgreSQL volume',async()=>{
 const use=({data})=>readApplicationBackup(input,settings,env,{api:async(query,variables)=>{
  assert.equal(query,applicationBackupQuery);
  assert.deepEqual(variables,{projectId:settings.projectId,environmentId:settings.environmentId,serviceId:postgresId,volumeInstanceId});
  return data;
 },now});
 assert.deepEqual(await use(nativeBackup()),{id:snapshotId,volumeId,volumeInstanceId,serviceId:postgresId,
  createdAt:'2026-12-30T09:45:00.000Z',expiresAt:'2027-01-04T09:45:00.000Z'});
 for(const change of [({snapshot})=>{snapshot.createdAt='2026-12-30T08:59:59Z';},({snapshot})=>{snapshot.createdAt='2026-12-30T11:00:00Z';},
  ({snapshot})=>{snapshot.expiresAt='2027-01-02T09:59:59Z';},({snapshot})=>{snapshot.expiresAt=null;},({snapshot})=>{snapshot.referencedMB=null;},
  ({data})=>{data.backups=[];},({data})=>{data.source.serviceId=uuid(11);},({data})=>{data.environment.volumeInstances.pageInfo.hasNextPage=true;},
  ({volume})=>{volume.id=uuid(12);},({volume})=>{volume.isPendingDeletion=true;}]){
  const fixture=nativeBackup();change(fixture);await assert.rejects(use(fixture));
 }
});

test('only the compatible profile reuses a scheduled snapshot from the preceding day',async()=>{
 const {data,snapshot}=nativeBackup();
 const use=(selected,clock=now)=>readApplicationBackup(selected,settings,env,{api:async()=>data,now:clock});
 snapshot.createdAt='2026-12-29T10:00:00Z';
 await assert.rejects(use(input),/freshness/);
 assert.equal((await use(compatibleInput)).id,snapshotId);
 await assert.rejects(use(compatibleInput,()=>now()+6*3600000+1),/freshness/);
 snapshot.expiresAt='2027-01-02T09:59:59Z';
 await assert.rejects(use(compatibleInput),/rollback window/);
});

test('only a fresh signed routine proof for the exact OCI image can reuse the recovery pair',()=>{
 const nowMs=now(),at=ms=>new Date(nowMs+ms).toISOString(),hour=3600000;
 const target={...runtimeEnv(),KINGDOM_RESTORE_TEST_DATABASE:'',KINGDOM_BACKUP_RECIPIENT:recipient,RAILWAY_DEPLOYMENT_ID:uuid(13)};
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 const signingKey=publicKey.export({type:'spki',format:'pem'});
 const current=proof();
 const release={...current,protocol:applicationProofProtocol,runId,issuedAt:at(0),expiresAt:at(60000),application:{
  profile:compatibleApplicationProfile,direction:'forward',baselineSha,baselineImage:input.baselineImage,baselineDeploymentId:uuid(12),schemaDigest:hex,
  change:{classification:'compatible',digest:hex,changedFiles:2},compatibilityDigest:hex,
  rollback:{prepareRunId:'21',artifactId:'22',artifactDigest:'sha256:'+hex,candidateDigest:hex},
  snapshot:{id:snapshotId,volumeId,volumeInstanceId,serviceId:postgresId,createdAt:at(-24*hour),expiresAt:at(4*24*hour)},
  recovery:{archiveId:'23',archiveZipSha256:hex,authenticationArtifactId:'24',createdAt:at(-7*24*hour),preservationSha256:hex,
   recipient,sourceClusterDigest:hex,sourceState:hex}}};
 const verify=(value,live=target)=>verifyProof(signProof(value,privateKey),signingKey,live,current.candidateDigest,{now:nowMs,imageIdentity:current.image.candidate.identity});
 assert.deepEqual(verify(release).application,release.application);
 for(const edit of [a=>a.profile='unchecked',a=>a.baselineDeploymentId=target.RAILWAY_DEPLOYMENT_ID,
  a=>a.snapshot.createdAt=at(-30*hour),a=>a.snapshot.expiresAt=at(72*hour),a=>a.recovery.createdAt=at(-8*24*hour),
  a=>a.recovery.recipient='age1'+'b'.repeat(58),a=>a.change.classification='full',a=>delete a.compatibilityDigest,
  a=>a.rollback.artifactId='unknown']){
  const changed=structuredClone(release);edit(changed.application);assert.throws(()=>verify(changed));
 }
 assert.throws(()=>verify(release,{...target,KINGDOM_RESTORE_TEST_DATABASE:'not-allowed'}));
 assert.throws(()=>verify(release,{...target,KINGDOM_RELEASE_IMAGE_DIGEST:'sha256:'+hex}));
});

const step=(name,conclusion='success')=>({name,status:'completed',conclusion});
const archiveZip=Buffer.from('synthetic one-entry archive');
const hash='sha256:'+createHash('sha256').update(archiveZip).digest('hex');
const downloadUrl='https://test.blob.core.windows.net/immutable-receipt?sig=synthetic';
const repo={id:13,full_name:env.GITHUB_REPOSITORY};
const workflowRun=(run,head_sha,conclusion)=>({id:Number(run),run_attempt:1,path:'.github/workflows/production-release.yml',event:'workflow_dispatch',
 head_branch:'release/production',head_sha,repository:repo,head_repository:repo,status:'completed',conclusion});
test('an independent logical backup must come from a successful protected non-promoting attempt',async()=>{
 const logical={runId:'440',artifactId:'441',artifactDigest:hash};
 const run={...workflowRun(logical.runId,sha,'success'),actor:{login:'owner'},triggering_actor:{login:'owner'}};
 const artifact={id:441,name:'kingdom-recovery-440-1',expired:false,digest:hash,size_in_bytes:2_950_000_000,
  workflow_run:{id:440,head_sha:sha,head_branch:'release/production',repository_id:13,head_repository_id:13},expires_at:'2027-01-04T10:00:00Z'};
 const job=(name,steps)=>({name,status:'completed',conclusion:'success',run_id:440,run_attempt:1,head_sha:sha,steps});
 const jobs=[job('safety',[step('Verify protected branch, owner approval rule and successful exact-commit checks')]),job('release',[
  step('Take and independently export the fresh Gabe logical backup'),step('Retain encrypted recovery backup before any deployment'),
  step('Verify exact uploaded recovery receipt is visible through authenticated GitHub API'),step('Verify the independently downloaded logical backup without deploying'),
  step('Promote a compatible application image after independent recovery and read-only checks','skipped')])];
 const get=async(change=()=>{})=>{
  const fixture=structuredClone({run,artifact,jobs});change(fixture);
  return readProtectedLogical(logical,env,{now,fetcher:async url=>{
   if(url.includes('/artifacts/'))return Response.json(fixture.artifact);
   if(url.includes('/jobs?'))return Response.json({jobs:fixture.jobs,total_count:fixture.jobs.length});
   return Response.json(fixture.run);
  }});
 };
 assert.deepEqual(await get(),artifact);
 for(const change of [f=>{f.run.run_attempt=2;},f=>{f.run.head_sha=baselineSha;},f=>{f.artifact.digest='sha256:'+hex;},
  f=>{f.artifact.expires_at='2027-01-02T09:59:59Z';},f=>{f.jobs[1].steps.at(-1).conclusion='success';}])await assert.rejects(get(change));
});
function archiveEvidence(){
 const producer=workflowRun(receiptRunId,receiptSha,'success'),original=workflowRun(originalRunId,originalSha,'failure');
 const makeJob=(run,name,conclusion,steps=[])=>({name,conclusion,steps,run_id:run.id,run_attempt:run.run_attempt,head_sha:run.head_sha,status:'completed'});
 const makeArtifact=(run,id,name,digest,size_in_bytes)=>({id:Number(id),name,digest,size_in_bytes,expired:false,expires_at:'2027-01-04T09:45:00Z',
  workflow_run:{id:run.id,head_sha:run.head_sha,head_branch:run.head_branch,repository_id:repo.id,head_repository_id:repo.id}});
 const producerJobs=[makeJob(producer,'safety','success',[step('Verify protected branch, owner approval rule and successful exact-commit checks')]),
  makeJob(producer,'archive-verify','success',['Select the exact protected recovery evidence and check runner scratch',
   'Check the proposed recipient or verify the exact archive with PostgreSQL 18','Retain independent recovery authentication receipt'].map(name=>step(name))),
  ...['release','image-prepare','registrar-config'].map(name=>makeJob(producer,name,'skipped'))];
 const originalJobs=[makeJob(original,'safety','success',[step('Verify protected branch, owner approval rule and successful exact-commit checks'),step('Validate owner rehearsal reuse intent')]),
  makeJob(original,'release','failure',[
   ...['Authorize image release inside the protected production environment','Authenticate retained exact-image candidate and registry before recovery',
    'Verify game target and empty staging before recovery without signing credentials','Run private backup and isolated restored-copy job; independently export encrypted recovery',
    'Retain encrypted recovery backup before any deployment','Verify exact uploaded recovery receipt is visible through authenticated GitHub API',
    'Independently download and verify retained recovery artifact'].map(name=>step(name)),
   step('Seal successful image rehearsal eligibility','failure'),step('Retain signed image rehearsal eligibility receipt','skipped'),
   step('Promote only after every backup gate; verify health and saved realm','skipped'),
   step('Promote the exact image from the separately approved rehearsal','skipped')])];
 const authentication={artifactZipSha256:hex,zipBytes:300,ciphertextSha256:hex,ciphertextBytes:200,plaintextSha256:hex,plaintextBytes:100,
  sourceSha:originalSha,jobId:'gh_'+originalRunId+'_1_'+hex,recipient,pgRestore:'pg_restore (PostgreSQL) 18.7'};
 const recovery={createdAt:'2026-12-29T00:00:00.000Z',projectId:settings.projectId,environmentId:settings.environmentId,gameServiceId:settings.gameServiceId,
  sourceHost:settings.sourceHost,sourceDatabase:settings.sourceDatabase,sourceClusterDigest:hex,sourceState:hex,preservationSha256:hex};
 const receipt={protocol:'kingdom-recovery-archive-authentication-v1',runId:originalRunId,attempt:'1',artifactId:originalArtifactId,authentication,recovery};
 const artifact=makeArtifact(producer,receiptArtifactId,'kingdom-recovery-authentication-'+receiptRunId+'-1',hash,archiveZip.length);
 const archive=makeArtifact(original,originalArtifactId,'kingdom-recovery-'+originalRunId+'-1','sha256:'+hex,authentication.zipBytes);
 return {producer,original,producerJobs,originalJobs,receipt,artifact,archive};
}

test('archive receipt admission authenticates the protected verifier and original restore without another archive download',async()=>{
 const use=(fixture,selected=input)=>{
  const {producer,original,producerJobs,originalJobs,receipt,artifact,archive}=fixture;
  const fetcher=async(url,options)=>{
   if(url===downloadUrl){assert.equal(options.headers,undefined);return new Response(archiveZip);}
   const api='https://api.github.com/repos/catillatio/test';
   assert.ok(url.startsWith(api+'/'));
   assert.equal(options.headers.authorization,'Bearer synthetic');
   switch(url.slice(api.length)){
    case '/actions/runs/300':case '/actions/runs/300/attempts/1':return Response.json(producer);
    case '/actions/runs/150':case '/actions/runs/150/attempts/1':return Response.json(original);
    case '/actions/runs/300/attempts/1/jobs?per_page=100':return Response.json({jobs:producerJobs,total_count:producerJobs.length});
    case '/actions/runs/150/attempts/1/jobs?per_page=100':return Response.json({jobs:originalJobs,total_count:originalJobs.length});
    case '/actions/artifacts/301':return Response.json(artifact);
    case '/actions/artifacts/151':return Response.json(archive);
    case '/actions/artifacts/301/zip':return Response.redirect(downloadUrl,302);
    case '/branches/release%2Fproduction':return Response.json({protected:true,commit:{sha}});
    default:assert.fail('An unexpected URL was requested.');
   }
  };
  const runCommand=async(binary,args)=>{
   assert.equal(binary,'unzip');
   if(args[0]==='-Z1')return 'recovery-authentication.json';
   assert.equal(args[0],'-p');assert.equal(args[2],'recovery-authentication.json');
   return JSON.stringify(receipt);
  };
  return readApplicationRecovery(selected,settings,env,{fetcher,runCommand,now});
 };
 const positive=archiveEvidence();
 assert.deepEqual(await use(positive),positive.receipt);
 for(const change of [({producer})=>{producer.run_attempt=2;},({artifact})=>{artifact.digest='sha256:'+hex;},
  ({producerJobs})=>{producerJobs[1].steps.pop();},({originalJobs})=>{originalJobs[1].steps[3].conclusion='skipped';},
  ({archive})=>{archive.digest='sha256:'+'f'.repeat(64);},({receipt})=>{receipt.authentication.recipient='age1'+'b'.repeat(58);},
  ({receipt})=>{receipt.recovery.createdAt='2026-11-29T10:00:00.000Z';},({receipt})=>{receipt.recovery.sourceDatabase='alternate';}]){
  const fixture=archiveEvidence();change(fixture);await assert.rejects(use(fixture));
 }
 assert.deepEqual(await use(archiveEvidence(),compatibleInput),positive.receipt);
 const stale=archiveEvidence();stale.receipt.recovery.createdAt='2026-12-22T09:59:59.999Z';
 await assert.rejects(use(stale,compatibleInput),/original freshness window/);
 assert.deepEqual(await use(stale),stale.receipt);
 for(const expiredEntry of ['archive','artifact']){
  const fixture=archiveEvidence();fixture[expiredEntry].expires_at='2027-01-02T09:59:59.999Z';
  await assert.rejects(use(fixture,compatibleInput),/rollback retention window/);
 }
});
