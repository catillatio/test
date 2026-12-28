import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {applicationBackupQuery,applicationInputs,readApplicationBackup,readApplicationRecovery,readProtectedLogical} from '../deployment/release/application-authority.mjs';
import {imageRepository} from '../deployment/release/image-policy.mjs';

const now=()=>Date.parse('2026-12-30T10:00:00.000Z');
const uuid=n=>'00000000-0000-0000-0000-'+String(n).padStart(12,'0');
const sha='a'.repeat(40),baselineSha='b'.repeat(40),originalSha='c'.repeat(40),receiptSha='d'.repeat(40),hex='e'.repeat(64);
const recipient='age1'+'a'.repeat(58),runId='500',receiptRunId='300',receiptArtifactId='301',originalRunId='150',originalArtifactId='151';
const snapshotId=uuid(7),volumeId=uuid(8),volumeInstanceId=uuid(9),postgresId=uuid(10);
const settings={sha,projectId:uuid(1),environmentId:uuid(2),gameServiceId:uuid(3),sourceHost:'postgres.railway.internal',sourceDatabase:'railway'};
const input={baselineSha,baselineImage:imageRepository+'@sha256:'+hex,schemaDigest:hex,receiptRunId,receiptArtifactId,snapshotId,volumeId,volumeInstanceId};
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
 const use=fixture=>{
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
  return readApplicationRecovery(input,settings,env,{fetcher,runCommand,now});
 };
 const positive=archiveEvidence();
 assert.deepEqual(await use(positive),positive.receipt);
 for(const change of [({producer})=>{producer.run_attempt=2;},({artifact})=>{artifact.digest='sha256:'+hex;},
  ({producerJobs})=>{producerJobs[1].steps.pop();},({originalJobs})=>{originalJobs[1].steps[3].conclusion='skipped';},
  ({archive})=>{archive.digest='sha256:'+'f'.repeat(64);},({receipt})=>{receipt.authentication.recipient='age1'+'b'.repeat(58);},
  ({receipt})=>{receipt.recovery.createdAt='2026-11-29T10:00:00.000Z';},({receipt})=>{receipt.recovery.sourceDatabase='alternate';}]){
  const fixture=archiveEvidence();change(fixture);await assert.rejects(use(fixture));
 }
});
