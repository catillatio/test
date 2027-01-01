import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {digest,logicalArtifactLimitBytes,logicalCiphertextLimitBytes,sha,uuid} from './protocol.mjs';
import {imageDigest,imageRepository} from './image-policy.mjs';
import {boundedBody,command} from './image.mjs';
import {archiveDownloadURL,selectRecoveryArchive} from './rehearsal.mjs';
import {railwayClient} from './registrar-config.mjs';
import {applicationAdmissionMs,applicationBootstrapProfile,bootstrapReverseReserveMs,compatibleApplicationProfile,gabeRecoveryProfile,isCompatibleApplication,recoveryAgeFor,recoveryPointProfile,riskBasedApplicationProfile,snapshotAgeFor,snapshotMinRemainingMs} from './application-policy.mjs';

const repository='catillatio/test',branch='release/production';
const artifactLimit=65536,receiptEntry='recovery-authentication.json';
const id=/^[1-9][0-9]{0,15}$/;
const keys=(value,expected)=>assert.deepEqual(Object.keys(value??{}).sort(),expected.slice().sort());
const matchesId=value=>typeof value==='string'&&id.test(value)&&Number.isSafeInteger(Number(value));

export function checkRecoveryPointSelector(input,currentRun){
 keys(input,['receiptArtifactDigest','receiptArtifactId','runId']);
 assert.ok(matchesId(input.runId)&&matchesId(input.receiptArtifactId));
 assert.notEqual(input.runId,currentRun);
 assert.match(input.receiptArtifactDigest??'',imageDigest);
 return input;
}

function timestamp(value){
 assert.equal(typeof value,'string');
 assert.match(value,/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/);
 const time=Date.parse(value);
 assert.ok(Number.isFinite(time));
 assert.equal(new Date(time).toISOString().slice(0,19),value.slice(0,19));
 return time;
}

export function applicationInputs(env){
 const raw=env.KINGDOM_APPLICATION_ONLY;
 if(raw===undefined||raw==='')return null;
 assert.equal(typeof raw,'string');assert.ok(raw.length<=4096);
 assert.equal(env.GITHUB_REPOSITORY,repository);assert.equal(env.GITHUB_REF,'refs/heads/'+branch);
 assert.equal(env.GITHUB_EVENT_NAME,'workflow_dispatch');assert.equal(env.GITHUB_RUN_ATTEMPT,'1');
 assert.equal(env.KINGDOM_IMAGE_OPERATION,'image-release');assert.ok(['true','false'].includes(env.KINGDOM_IMAGE_PROMOTE));
 assert.equal(env.KINGDOM_IMAGE_EXCLUSIVE_WINDOW,'true');assert.ok(!env.KINGDOM_REHEARSAL);
 assert.ok(!env.KINGDOM_EXPECTED_RECIPIENT);
 for(const flag of [env.KINGDOM_RECORD_REHEARSAL,env.KINGDOM_IMAGE_INSTALL_REGISTRY_CREDENTIALS])assert.ok([undefined,'','false'].includes(flag));
 const owner=env.KINGDOM_RELEASE_OWNER?.toLowerCase();
 assert.match(owner??'',/^[a-z0-9-]{1,39}$/);
 assert.equal(env.GITHUB_ACTOR?.toLowerCase(),owner);assert.equal(env.GITHUB_TRIGGERING_ACTOR?.toLowerCase(),owner);
 const input=JSON.parse(raw);
 const common=['baselineSha','baselineImage','schemaDigest','receiptRunId','receiptArtifactId'];
 const promoting=env.KINGDOM_IMAGE_PROMOTE==='true';
 const snapshot=['snapshotId','volumeId','volumeInstanceId'];
 if(input.profile===gabeRecoveryProfile){
  keys(input,[...common,'profile',...(promoting?['logical']:[])]);
  if(promoting){
   keys(input.logical,['runId','artifactId','artifactDigest']);
   assert.ok(matchesId(input.logical.runId)&&matchesId(input.logical.artifactId));
   assert.notEqual(input.logical.runId,env.GITHUB_RUN_ID);
   assert.match(input.logical.artifactDigest??'',imageDigest);
  }
 }else if(input.profile===recoveryPointProfile){
  assert.ok(!promoting,'Recovery point capture cannot promote an image.');
  keys(input,[...common,'profile','baselineDeploymentId']);
  assert.match(input.baselineDeploymentId??'',uuid);
 }else if(isCompatibleApplication(input.profile)){
  assert.ok(promoting,'Compatible application admission cannot create recovery points.');
  const point=input.profile!==compatibleApplicationProfile&&Object.hasOwn(input,'point');
  keys(input,[...common,...(point?['point']:snapshot),'profile','baselineDeploymentId','changeDigest','compatibilityDigest','reviewCommentId']);
  if(point)checkRecoveryPointSelector(input.point,env.GITHUB_RUN_ID);
  assert.match(input.baselineDeploymentId??'',uuid);
  assert.ok(matchesId(input.reviewCommentId));
  for(const field of ['changeDigest','compatibilityDigest'])assert.match(input[field]??'',digest);
 }else{
  assert.ok(promoting,'A non-promoting application dispatch is only for the isolated logical backup.');
  keys(input,[...common,...snapshot]);
 }
 assert.match(input.baselineSha,sha);assert.match(input.schemaDigest,digest);
 const prefix=imageRepository+'@';
 assert.equal(typeof input.baselineImage,'string');assert.ok(input.baselineImage.startsWith(prefix));
 assert.match(input.baselineImage.slice(prefix.length),imageDigest);
 assert.ok(matchesId(input.receiptRunId)&&matchesId(input.receiptArtifactId));
 assert.notEqual(input.receiptRunId,env.GITHUB_RUN_ID);
 if(![gabeRecoveryProfile,recoveryPointProfile].includes(input.profile)&&!input.point)for(const field of snapshot)assert.match(input[field]??'',uuid);
 return input;
}

export async function checkCompatibleChange(input,candidateSha,{runCommand=command,preflight=false,verifiedBootstrapSha}={}){
 assert.ok(isCompatibleApplication(input.profile));
 const {inspectApplicationChange,inspectBootstrapChange,inspectReviewedStorageChange,reviewedStorageRuntimeSha,checkStoragePredecessor}=await import('./application-change.mjs');
 assert.match(candidateSha??'',sha);assert.match(input.baselineSha??'',sha);
 assert.notEqual(input.baselineSha,candidateSha,'Review requires two distinct commit identities.');
 await runCommand('git',['merge-base','--is-ancestor',input.baselineSha,candidateSha]);
 const raw=await runCommand('git',['diff','--raw','-z','--no-abbrev','--no-renames','--no-ext-diff','--no-textconv','--no-relative','--ignore-submodules=none',input.baselineSha,candidateSha,'--'],
  {trim:false,encoding:'buffer',maxBuffer:1024*1024});
 const storage=input.profile===riskBasedApplicationProfile&&inspectReviewedStorageChange(raw,input.baselineSha,candidateSha);
 if(storage){
  assert.ok(preflight||input.baselineSha===verifiedBootstrapSha,'The reviewed storage rollout requires the signed forward bootstrap deployment.');
  const buildPaths=['src','views','public','rulesets','migrations','deployment','Dockerfile','.dockerignore','package.json','package-lock.json','tsconfig.json'];
  const controllerPaths=['application-authority.mjs','application-change.mjs'];
  try{
   checkStoragePredecessor(await runCommand('git',['diff','--raw','-z','--no-abbrev','--no-renames','--no-ext-diff','--no-textconv','--no-relative','--ignore-submodules=none',reviewedStorageRuntimeSha,input.baselineSha,'--',
    ...buildPaths.map(path=>':(top)knights-reforged/'+path),
    ...controllerPaths.map(path=>':(top,exclude)knights-reforged/deployment/release/'+path)],{trim:false,encoding:'buffer',maxBuffer:64*1024}));
  }catch{throw new Error('The bootstrap runtime differs from the reviewed storage predecessor.');}
 }
 const inspect=input.profile===applicationBootstrapProfile?inspectBootstrapChange:inspectApplicationChange;
 const change=storage||inspect(raw,input.baselineSha,candidateSha);
 assert.equal(change.digest,input.changeDigest,'The owner-reviewed deployed-to-candidate diff changed.');
 return change;
}

export const applicationBackupQuery=`query KingdomApplicationBackup($projectId:String!,$environmentId:String!,$serviceId:String!,$volumeInstanceId:String!){
 environment(id:$environmentId,projectId:$projectId){id projectId name
  volumeInstances{edges{node{id volumeId serviceId mountPath isPendingDeletion}} pageInfo{hasNextPage hasPreviousPage}}}
 source:serviceInstance(environmentId:$environmentId,serviceId:$serviceId){serviceId environmentId}
 backups:volumeInstanceBackupList(volumeInstanceId:$volumeInstanceId){id createdAt expiresAt referencedMB}
}`;

export async function readApplicationBackup(input,settings,env,{api=railwayClient(env.RAILWAY_TOKEN),now=Date.now}={}){
 const {projectId,environmentId}=settings,serviceId=env.RAILWAY_PG_SERVICE_ID;
 for(const value of [projectId,environmentId,serviceId])assert.match(value,uuid);
 assert.notEqual(serviceId,settings.gameServiceId);assert.notEqual(serviceId,env.RAILWAY_VERIFY_PG_SERVICE_ID);
 const data=await api(applicationBackupQuery,{projectId,environmentId,serviceId,volumeInstanceId:input.volumeInstanceId});
 assert.equal(data.environment?.projectId,projectId);assert.equal(data.environment?.id,environmentId);
 assert.equal(data.environment?.name,'production');
 assert.equal(data.source?.serviceId,serviceId);assert.equal(data.source?.environmentId,environmentId);
 const volumes=data.environment.volumeInstances;
 assert.equal(volumes.pageInfo?.hasNextPage,false);assert.equal(volumes.pageInfo?.hasPreviousPage,false);
 const matching=volumes.edges.map(({node})=>node).filter(volume=>volume.serviceId===serviceId);
 assert.equal(matching.length,1);
 const [volume]=matching;
 assert.equal(volume.id,input.volumeInstanceId);assert.equal(volume.volumeId,input.volumeId);
 assert.equal(volume.mountPath,'/var/lib/postgresql/data');assert.equal(volume.isPendingDeletion,false);
 const snapshots=data.backups.filter(snapshot=>snapshot.id===input.snapshotId);
 assert.equal(snapshots.length,1);
 const snapshot=snapshots[0];
 assert.ok(Number.isFinite(snapshot.referencedMB)&&snapshot.referencedMB>0);
 const createdAt=timestamp(snapshot.createdAt),expiresAt=timestamp(snapshot.expiresAt),observed=now();
 assert.ok(createdAt<=observed&&observed-createdAt<=snapshotAgeFor(input.profile),'The native backup is outside the release freshness window.');
 assert.ok(expiresAt>=observed+snapshotMinRemainingMs,'The native backup does not cover the rollback window.');
 return {id:snapshot.id,volumeId:volume.volumeId,volumeInstanceId:volume.id,serviceId,
  createdAt:new Date(createdAt).toISOString(),expiresAt:new Date(expiresAt).toISOString()};
}

async function githubJson(env,path,fetcher){
 assert.equal(env.GITHUB_REPOSITORY,repository);
 assert.ok(env.GH_TOKEN&&!/[\r\n]/.test(env.GH_TOKEN));
 const response=await fetcher('https://api.github.com/repos/'+repository+path,{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(15000),
  headers:{authorization:'Bearer '+env.GH_TOKEN,accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}});
 assert.equal(response.status,200,'Authenticated recovery evidence is unavailable.');
 return JSON.parse((await boundedBody(response)).toString('utf8'));
}

export async function readCompatibleReview(input,change,env,{fetcher=globalThis.fetch}={}){
 assert.ok(isCompatibleApplication(input.profile));
 assert.ok(matchesId(input.reviewCommentId));
 const owner=env.KINGDOM_RELEASE_OWNER?.toLowerCase();assert.match(owner??'',/^[a-z0-9-]{1,39}$/);
 const comment=await githubJson(env,'/issues/comments/'+input.reviewCommentId,fetcher);
 assert.equal(String(comment.id),input.reviewCommentId);
 assert.match(comment.issue_url??'',/^https:\/\/api\.github\.com\/repos\/catillatio\/test\/issues\/[1-9][0-9]*$/);
 assert.equal(comment.user?.type,'User');
 assert.equal(comment.user.login?.toLowerCase(),owner);
 assert.equal(comment.author_association,'OWNER');
 assert.equal(timestamp(comment.created_at),timestamp(comment.updated_at),'Use a new owner review for changed evidence.');
 const prefix='KR_COMPATIBLE_RELEASE_V1\n',body=comment.body;
 assert.ok(typeof body==='string'&&body.length<=4096&&body.startsWith(prefix));
 assert.equal(createHash('sha256').update(body).digest('hex'),input.compatibilityDigest,'The owner-reviewed evidence changed.');
 const report=JSON.parse(body.slice(prefix.length));
 const expected={baselineSha:input.baselineSha,baselineImage:input.baselineImage,baselineDeploymentId:input.baselineDeploymentId,
  candidateSha:env.GITHUB_SHA,candidateManifestDigest:env.KINGDOM_IMAGE_MANIFEST_DIGEST,changeDigest:change.digest,classification:change.classification};
 assert.match(expected.candidateSha??'',sha);assert.match(expected.candidateManifestDigest??'',imageDigest);
 keys(report,[...Object.keys(expected),'schemaDigest','testReportSha256','results']);
 for(const [field,value] of Object.entries(expected))assert.equal(report[field],value,'The review is for a different release pair.');
 assert.equal(report.schemaDigest,input.schemaDigest);assert.match(report.testReportSha256??'',digest);
 const runtimeResult=change.classification==='compatible'?'passed':'unchanged';
 assert.deepEqual(report.results,{databaseContract:'unchanged',requests:'passed',rollback:'passed',
  bidirectionalPersistence:runtimeResult,overlap:runtimeResult,
  ...(input.profile===applicationBootstrapProfile?{immutableGameRuntime:'identical',independentControllerReview:'passed'}:{})});
 return report;
}

function checkReceiptProducer(input,run,attempt,artifact,jobs,now){
 const expectedRepository=run.repository?.id;
 assert.ok(Number.isSafeInteger(expectedRepository)&&expectedRepository>0);
 assert.match(run.head_sha??'',sha);
 for(const origin of [run,attempt]){
  assert.ok(Number.isSafeInteger(origin.id));assert.equal(String(origin.id),input.receiptRunId);assert.equal(origin.run_attempt,1);
  assert.equal(origin.path,'.github/workflows/production-release.yml');assert.equal(origin.event,'workflow_dispatch');
  assert.equal(origin.head_branch,branch);assert.equal(origin.head_sha,run.head_sha);
  for(const repo of [origin.repository,origin.head_repository]){
   assert.equal(repo?.full_name,repository);assert.equal(repo.id,expectedRepository);
  }
  assert.equal(origin.status,'completed');assert.equal(origin.conclusion,'success');
 }
 assert.ok(Number.isSafeInteger(artifact.id));assert.equal(String(artifact.id),input.receiptArtifactId);
 assert.equal(artifact.name,'kingdom-recovery-authentication-'+input.receiptRunId+'-1');
 assert.equal(artifact.expired,false);assert.ok(timestamp(artifact.expires_at)>now);
 assert.match(artifact.digest??'',imageDigest);assert.ok(Number.isSafeInteger(artifact.size_in_bytes)&&artifact.size_in_bytes>0&&artifact.size_in_bytes<=artifactLimit);
 const binding=artifact.workflow_run;
 assert.equal(binding?.id,run.id);assert.equal(binding.head_sha,run.head_sha);assert.equal(binding.head_branch,branch);
 assert.equal(binding.repository_id,expectedRepository);assert.equal(binding.head_repository_id,expectedRepository);
 assert.ok(Array.isArray(jobs.jobs)&&jobs.total_count===jobs.jobs.length);
 function job(name,conclusion){
  const selected=jobs.jobs.filter(item=>item.name===name);
  assert.equal(selected.length,1);
  const [item]=selected;
  assert.equal(item.run_id,run.id);assert.equal(item.run_attempt,1);assert.equal(item.head_sha,run.head_sha);
  assert.equal(item.status,'completed');assert.equal(item.conclusion,conclusion);
  return item;
 }
 function successfulStep(steps,name){
  const selected=steps.filter(step=>step.name===name);
  assert.equal(selected.length,1);assert.equal(selected[0].status,'completed');assert.equal(selected[0].conclusion,'success');
 }
 successfulStep(job('safety','success').steps,'Verify protected branch, owner approval rule and successful exact-commit checks');
 const verify=job('archive-verify','success');
 for(const name of ['Select the exact protected recovery evidence and check runner scratch',
  'Check the proposed recipient or verify the exact archive with PostgreSQL 18','Retain independent recovery authentication receipt'])successfulStep(verify.steps,name);
 for(const name of ['release','image-prepare','registrar-config'])job(name,'skipped');
}

function checkRecoveryReceipt(receipt,settings,env,now,profile){
 keys(receipt,['protocol','runId','attempt','artifactId','authentication','recovery']);
 assert.equal(receipt.protocol,'kingdom-recovery-archive-authentication-v1');
 const {runId,attempt,artifactId,authentication,recovery}=receipt;
 for(const value of [runId,attempt,artifactId])assert.ok(matchesId(value));
 keys(authentication,['artifactZipSha256','zipBytes','sourceSha','jobId','recipient','ciphertextSha256','ciphertextBytes','plaintextSha256','plaintextBytes','pgRestore']);
 assert.match(authentication.sourceSha,sha);
 assert.ok(authentication.jobId.startsWith('gh_'+runId+'_'+attempt+'_'));
 assert.match(authentication.recipient,/^age1[a-z0-9]{58}$/);assert.equal(authentication.recipient,env.KINGDOM_BACKUP_RECIPIENT);
 assert.match(authentication.pgRestore,/^pg_restore \(PostgreSQL\) 18\.\d+$/);
 for(const field of ['artifactZipSha256','ciphertextSha256','plaintextSha256'])assert.match(authentication[field],digest);
 for(const field of ['zipBytes','ciphertextBytes','plaintextBytes'])assert.ok(Number.isSafeInteger(authentication[field])&&authentication[field]>0);
 keys(recovery,['createdAt','projectId','environmentId','gameServiceId','sourceHost','sourceDatabase','sourceClusterDigest','sourceState','preservationSha256']);
 for(const field of ['projectId','environmentId','gameServiceId','sourceHost','sourceDatabase'])assert.equal(recovery[field],settings[field]);
 for(const field of ['sourceClusterDigest','sourceState','preservationSha256'])assert.match(recovery[field],digest);
 const createdAt=timestamp(recovery.createdAt);
 if(profile!==compatibleApplicationProfile&&env.KINGDOM_RECOVERY_NOT_BEFORE)
  assert.ok(createdAt>=timestamp(env.KINGDOM_RECOVERY_NOT_BEFORE),'Independent recovery predates the material recovery boundary.');
 assert.ok(createdAt<=now&&now-createdAt<=recoveryAgeFor(profile),'Independent restore evidence is outside its original freshness window.');
}

async function readEvidenceZip(env,artifact,entry,{fetcher,runCommand}){
 const url=await archiveDownloadURL(env,String(artifact.id),fetcher);
 const download=await fetcher(url,{redirect:'error',signal:AbortSignal.timeout(15000)});
 assert.equal(download.status,200);
 const bytes=await boundedBody(download,artifactLimit);
 assert.equal(bytes.length,artifact.size_in_bytes);
 assert.equal('sha256:'+createHash('sha256').update(bytes).digest('hex'),artifact.digest);
 const folder=await mkdtemp(join(tmpdir(),'kingdom-recovery-evidence-'));
 try{
  const path=join(folder,'receipt.zip');
  await writeFile(path,bytes,{mode:0o600,flag:'wx'});
  const options={maxBuffer:artifactLimit,timeout:10000};
  assert.equal(await runCommand('unzip',['-Z1',path],options),entry);
  return JSON.parse(await runCommand('unzip',['-p',path,entry],options));
 }finally{await rm(folder,{recursive:true,force:true});}
}

export async function readApplicationRecovery(input,settings,env,{fetcher=globalThis.fetch,now=Date.now,runCommand=command}={}){
 const path='/actions/runs/'+input.receiptRunId,attemptPath=path+'/attempts/1';
 const get=path=>githubJson(env,path,fetcher);
 const [run,attempt,artifact,jobs]=await Promise.all([get(path),get(attemptPath),get('/actions/artifacts/'+input.receiptArtifactId),get(attemptPath+'/jobs?per_page=100')]);
 checkReceiptProducer(input,run,attempt,artifact,jobs,now());
 const receipt=await readEvidenceZip(env,artifact,receiptEntry,{fetcher,runCommand});
 checkRecoveryReceipt(receipt,settings,env,now(),input.profile);
 // Revalidate the exact original restore and immutable archive without fetching
 // the large ZIP again. Only the protected verifier vouches for its decryption.
 const {runId,attempt:originalAttempt,artifactId,authentication}=receipt;
 const original=await selectRecoveryArchive({...env,GITHUB_RUN_ID:input.receiptRunId,GITHUB_RUN_ATTEMPT:'1',
  KINGDOM_IMAGE_OPERATION:'archive-authenticate',KINGDOM_IMAGE_PROMOTE:'false',KINGDOM_RECORD_REHEARSAL:'false',KINGDOM_EXPECTED_RECIPIENT:'',
  KINGDOM_REHEARSAL:JSON.stringify({runId,attempt:originalAttempt,artifactId,sourceSha:authentication.sourceSha})},fetcher);
 assert.equal(original.recovery.digest,'sha256:'+authentication.artifactZipSha256);
 assert.equal(original.recovery.bytes,authentication.zipBytes);
 assert.ok(timestamp(original.artifact.expires_at)>now());
 if(isCompatibleApplication(input.profile)||input.profile===recoveryPointProfile){
  // The receipt is small, but the original marked-success archive must still
  // survive the rollback window. A reissued verifier receipt cannot refresh it.
  const keepUntil=now()+(input.profile===applicationBootstrapProfile?bootstrapReverseReserveMs:applicationAdmissionMs)+snapshotMinRemainingMs;
  assert.ok(timestamp(original.artifact.expires_at)>=keepUntil&&timestamp(artifact.expires_at)>=keepUntil,
   'Independent recovery evidence does not cover the rollback retention window.');
 }
 return receipt;
}

export async function readProtectedLogical(input,env,{fetcher=globalThis.fetch,now=Date.now,recoveryPoint=false}={}){
 const path='/actions/runs/'+input.runId;
 const get=path=>githubJson(env,path,fetcher);
 const [run,attempt,artifact,jobs]=await Promise.all([get(path),get(path+'/attempts/1'),
  get('/actions/artifacts/'+input.artifactId),get(path+'/attempts/1/jobs?per_page=100')]);
 const owner=env.KINGDOM_RELEASE_OWNER?.toLowerCase(),repositoryId=run.repository?.id;
 assert.ok(owner&&Number.isSafeInteger(repositoryId)&&repositoryId>0);
 for(const item of [run,attempt]){
  assert.equal(String(item.id),input.runId);assert.equal(item.run_attempt,1);
  assert.equal(item.event,'workflow_dispatch');assert.equal(item.path,'.github/workflows/production-release.yml');
  assert.equal(item.head_branch,branch);assert.equal(item.head_sha,env.GITHUB_SHA);
  assert.equal(item.status,'completed');assert.equal(item.conclusion,'success');
  for(const actor of [item.actor,item.triggering_actor])assert.equal(actor?.login?.toLowerCase(),owner);
  for(const repo of [item.repository,item.head_repository]){
   assert.equal(repo?.id,repositoryId);assert.equal(repo.full_name,repository);
  }
 }
 assert.equal(jobs.total_count,jobs.jobs.length);
 function job(name){
  const selected=jobs.jobs.filter(item=>item.name===name);
  assert.equal(selected.length,1);
  const [item]=selected;
  assert.equal(item.status,'completed');assert.equal(item.conclusion,'success');
  assert.equal(item.run_id,run.id);assert.equal(item.run_attempt,1);assert.equal(item.head_sha,env.GITHUB_SHA);
  return item;
 }
 function step(item,name,conclusion){
  const selected=item.steps.filter(value=>value.name===name);
  assert.equal(selected.length,1);assert.equal(selected[0].status,'completed');assert.equal(selected[0].conclusion,conclusion);
 }
 step(job('safety'),'Verify protected branch, owner approval rule and successful exact-commit checks','success');
 const release=job('release');
 for(const name of [recoveryPoint?'Capture a logical recovery point without deploying':'Take and independently export the fresh Gabe logical backup',
  recoveryPoint?'Retain the bounded logical recovery point':'Retain encrypted recovery backup before any deployment',
  'Verify exact uploaded recovery receipt is visible through authenticated GitHub API','Verify the independently downloaded logical backup without deploying'])step(release,name,'success');
 if(recoveryPoint){
  step(release,'Retain authenticated logical recovery point receipt','success');
  step(release,'Run private backup and isolated restored-copy job; independently export encrypted recovery','skipped');
  step(release,'Take and independently export the fresh Gabe logical backup','skipped');
  step(release,'Promote the one-time compatible controller bootstrap','skipped');
 }
 step(release,'Promote a compatible application image after independent recovery and read-only checks','skipped');
 assert.equal(String(artifact.id),input.artifactId);assert.equal(artifact.name,(recoveryPoint?'kingdom-logical-recovery-':'kingdom-recovery-')+input.runId+'-1');
 assert.equal(artifact.expired,false);assert.equal(artifact.digest,input.artifactDigest);
 assert.ok(Number.isSafeInteger(artifact.size_in_bytes)&&artifact.size_in_bytes>0&&artifact.size_in_bytes<=logicalArtifactLimitBytes);
 assert.equal(artifact.workflow_run?.id,run.id);assert.equal(artifact.workflow_run.head_sha,env.GITHUB_SHA);
 assert.equal(artifact.workflow_run.head_branch,branch);assert.equal(artifact.workflow_run.repository_id,repositoryId);
 assert.equal(artifact.workflow_run.head_repository_id,repositoryId);
 assert.ok(timestamp(artifact.expires_at)>=now()+snapshotMinRemainingMs);
 return artifact;
}

export const recoveryPointReceiptEntry='logical-recovery-point.json';

export function recoveryPointReceipt(settings,runId,logical){
 return {protocol:'kingdom-logical-recovery-point-v1',runId,sourceSha:settings.sha,
  projectId:settings.projectId,environmentId:settings.environmentId,gameServiceId:settings.gameServiceId,
  sourceHost:settings.sourceHost,sourceDatabase:settings.sourceDatabase,logical};
}

// Consume a small authenticated receipt from the protected backup-only
// workflow and prove that the exact independently downloaded archive survives.
// A routine deployment neither fetches the multi-GB ZIP nor starts a worker.
export async function readProtectedRecoveryPoint(input,settings,env,profile,{fetcher=globalThis.fetch,now=Date.now,runCommand=command}={}){
 checkRecoveryPointSelector(input,env.GITHUB_RUN_ID);
 const [artifact,run]=await Promise.all([githubJson(env,'/actions/artifacts/'+input.receiptArtifactId,fetcher),
  githubJson(env,'/actions/runs/'+input.runId,fetcher)]);
 assert.match(run.head_sha??'',sha);
 assert.equal(String(run.id),input.runId);assert.equal(run.head_branch,branch);
 assert.equal(artifact.name,'kingdom-logical-point-verification-'+input.runId+'-1');
 assert.equal(String(artifact.id),input.receiptArtifactId);assert.equal(artifact.expired,false);
 assert.equal(artifact.digest,input.receiptArtifactDigest);
 assert.ok(Number.isSafeInteger(artifact.size_in_bytes)&&artifact.size_in_bytes>0&&artifact.size_in_bytes<=artifactLimit);
 assert.ok(timestamp(artifact.expires_at)>=now()+snapshotMinRemainingMs);
 const binding=artifact.workflow_run;
 assert.equal(binding?.id,run.id);assert.equal(binding.head_sha,run.head_sha);assert.equal(binding.head_branch,branch);
 assert.ok(Number.isSafeInteger(run.repository?.id)&&run.repository.id>0);
 assert.equal(binding.repository_id,run.repository.id);assert.equal(binding.head_repository_id,run.repository.id);
 const point=await readEvidenceZip(env,artifact,recoveryPointReceiptEntry,{fetcher,runCommand});
 keys(point,['protocol','runId','sourceSha','projectId','environmentId','gameServiceId','sourceHost','sourceDatabase','logical']);
 assert.equal(point.protocol,'kingdom-logical-recovery-point-v1');
 assert.equal(point.runId,input.runId);assert.equal(point.sourceSha,run.head_sha);
 for(const key of ['projectId','environmentId','gameServiceId','sourceHost','sourceDatabase'])assert.equal(point[key],settings[key]);
 const logical=point.logical;
 assert.ok(matchesId(logical.backupArtifactId)&&logical.backupArtifactId!==input.receiptArtifactId);
 assert.match(logical.backupArtifactDigest??'',imageDigest);
 assert.ok(Number.isSafeInteger(logical.plaintextBytes)&&logical.plaintextBytes>100_000);
 assert.ok(Number.isSafeInteger(logical.ciphertextBytes)&&logical.ciphertextBytes>logical.plaintextBytes&&logical.ciphertextBytes<=logicalCiphertextLimitBytes);
 for(const field of ['plaintextSha256','ciphertextSha256','sourceClusterDigest','sourceState'])assert.match(logical[field]??'',digest);
 assert.match(logical.jobId??'',new RegExp('^gh_'+input.runId+'_1_[a-f0-9]{32}$'));
 assert.equal(logical.recipient,env.KINGDOM_BACKUP_RECIPIENT);
 assert.equal(env.KINGDOM_BACKUP_KEY_VERIFIED,'true','Owner backup key verification is required.');
 const capture=timestamp(logical.capturedAt),observed=now();
 assert.ok(capture<=observed&&observed-capture<snapshotAgeFor(profile),'The logical recovery point is outside the release freshness window.');
 const archive=await readProtectedLogical({runId:input.runId,artifactId:logical.backupArtifactId,artifactDigest:logical.backupArtifactDigest},
  {...env,GITHUB_SHA:run.head_sha},{fetcher,now,recoveryPoint:true});
 assert.ok(archive.size_in_bytes<=logical.ciphertextBytes+logicalArtifactLimitBytes-logicalCiphertextLimitBytes,'Logical artifact exceeds its packaging allowance.');
 assert.equal(timestamp(archive.expires_at),timestamp(logical.expiresAt));
 assert.ok(timestamp(artifact.expires_at)>=timestamp(archive.expires_at),'The receipt expires before its archive.');
 return logical;
}

// Code-only promotions carry the prior verified restore forward. A material
// full deployment cannot adopt older recovery coverage. The owner can record
// a later boundary for a material infrastructure change outside Git.
export function restoreEvidenceFloor(previous,env){
 const date=previous.application?.recovery?.createdAt??previous.rehearsal?.createdAt??previous.issuedAt;
 const floor=timestamp(date);
 return new Date(Math.max(floor,env.KINGDOM_RECOVERY_NOT_BEFORE?timestamp(env.KINGDOM_RECOVERY_NOT_BEFORE):0)).toISOString();
}

export async function readApplicationPoint(input,settings,env,options={}){
 return input.point?{logical:await readProtectedRecoveryPoint(input.point,settings,env,input.profile,options)}:
  {snapshot:await readApplicationBackup(input,settings,env,options)};
}
