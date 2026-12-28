import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile,appendFile,statfs} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {candidateDigest} from './candidate.mjs';
import {releaseInputs} from './guard.mjs';
import {checkJobReport,copyName,digest,httpsOrigin,releaseBudget,uuid} from './protocol.mjs';
import {readSignedProof,rehearsalDeadline,signProof} from './proof.mjs';
import {fileDigest,getFile} from './transfer.mjs';
import {waitForRecoveryArtifact} from './wait-recovery-artifact.mjs';

const repository='catillatio/test',branch='release/production';
const receiptProtocol='kingdom-image-rehearsal-v1';
const id=value=>{assert.match(value??'',/^[1-9][0-9]{0,15}$/);assert.ok(Number.isSafeInteger(Number(value)));return value;};
const sha256=value=>createHash('sha256').update(value).digest('hex');
const fields=(object,keys)=>Object.fromEntries(keys.map(key=>[key,object[key]]));
const exactKeys=(value,keys)=>assert.deepEqual(Object.keys(value).sort(),keys.slice().sort());
export const readinessWindowMs=releaseBudget.checkerMaxMs+5*60_000;
const receiptFile='receipt.txt';
const maxArchiveBytes=40*1024**3;
export function recordsRehearsal(env){
 if(env.KINGDOM_RECORD_REHEARSAL!=='true')return false;
 assert.equal(env.KINGDOM_IMAGE_OPERATION,'image-release');
 assert.equal(env.KINGDOM_IMAGE_PROMOTE,'false');
 assert.ok(!env.KINGDOM_REHEARSAL,'Recording and reuse are different protected runs.');
 return true;
}

export function reuseInputs(env){
 if(!env.KINGDOM_REHEARSAL)return null;
 assert.equal(env.KINGDOM_IMAGE_OPERATION,'image-release');
 assert.equal(env.KINGDOM_IMAGE_PROMOTE,'true');
 assert.equal(env.GITHUB_RUN_ATTEMPT,'1','A reuse approval cannot be rerun.');
 const owner=env.KINGDOM_RELEASE_OWNER?.toLowerCase();
 assert.match(owner??'',/^[a-z0-9-]{1,39}$/);
 assert.equal(env.GITHUB_ACTOR?.toLowerCase(),owner,'The realm owner must submit the offline receipt.');
 // GitHub supplies the initial dispatcher and the effective actor separately.
 assert.equal(env.GITHUB_TRIGGERING_ACTOR?.toLowerCase(),owner);
 const input=rehearsalInputs(env,['verification']);
 exactKeys(input.verification,['artifactZipSha256','zipBytes','sourceSha','jobId','recipient','ciphertextSha256','ciphertextBytes','plaintextSha256','plaintextBytes','pgRestore']);
 assert.match(input.verification?.artifactZipSha256??'',digest);
 return input;
}

function rehearsalInputs(env,extras=[]){
 return evidenceInputs(env,['receiptId'],extras);
}

function evidenceInputs(env,additionalIds,extras=[]){
 assert.ok(env.KINGDOM_REHEARSAL.length<=4096);
 const input=JSON.parse(env.KINGDOM_REHEARSAL);
 const ids=['runId','attempt','artifactId',...additionalIds];
 exactKeys(input,[...ids,...extras]);
 for(const key of ids)id(input[key]);
 assert.notEqual(input.runId,env.GITHUB_RUN_ID);
 assert.notEqual(input.artifactId,input.receiptId);
 return input;
}

function archiveDispatch(env,operation='archive-verify'){
 assert.equal(env.GITHUB_EVENT_NAME,'workflow_dispatch');
 assert.equal(env.GITHUB_REF,'refs/heads/'+branch);
 assert.equal(env.GITHUB_RUN_ATTEMPT,'1');
 assert.equal(env.KINGDOM_IMAGE_OPERATION,operation);
 assert.equal(env.KINGDOM_IMAGE_PROMOTE,'false');
 assert.equal(env.KINGDOM_RECORD_REHEARSAL,'false');
}

export function archiveInputs(env){
 archiveDispatch(env);
 assert.ok(!env.KINGDOM_EXPECTED_RECIPIENT,'An archive verification needs exact rehearsal evidence.');
 return rehearsalInputs(env);
}

export function recoveryArchiveInputs(env){
 archiveDispatch(env,'archive-authenticate');
 assert.ok(!env.KINGDOM_EXPECTED_RECIPIENT);
 const input=evidenceInputs(env,[],['sourceSha']);
 assert.match(input.sourceSha??'',/^[a-f0-9]{40}$/);
 return input;
}

export function recipientInputs(env){
 archiveDispatch(env);
 assert.ok(!env.KINGDOM_REHEARSAL,'Recipient verification cannot use rehearsal evidence.');
 assert.equal(env.KINGDOM_BACKUP_KEY_VERIFIED,'false');
 assert.match(env.KINGDOM_BACKUP_RECIPIENT??'',/^age1[a-z0-9]{58}$/);
 assert.match(env.KINGDOM_EXPECTED_RECIPIENT??'',/^age1[a-z0-9]{58}$/);
 assert.notEqual(env.KINGDOM_EXPECTED_RECIPIENT,env.KINGDOM_BACKUP_RECIPIENT,'The proposed recipient is already configured.');
 return env.KINGDOM_EXPECTED_RECIPIENT;
}

function githubRequest(env,path,fetcher,redirect){
 assert.equal(env.GITHUB_REPOSITORY,repository);assert.ok(env.GH_TOKEN&&!/[\r\n]/.test(env.GH_TOKEN));
 return fetcher('https://api.github.com/repos/'+repository+path,{redirect,cache:'no-store',signal:AbortSignal.timeout(10000),
  headers:{authorization:'Bearer '+env.GH_TOKEN,accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'}});
}

async function github(env,path,fetcher){
 const response=await githubRequest(env,path,fetcher,'error');
 assert.equal(response.status,200,'Authenticated GitHub rehearsal evidence is unavailable.');
 return response.json();
}

export async function currentProtectedHead(env,fetcher=fetch){
 const head=await github(env,'/branches/release%2Fproduction',fetcher);
 assert.equal(head.protected,true);assert.equal(head.commit.sha,env.GITHUB_SHA,'Protected head advanced after rehearsal.');
}

function artifactRecord(artifact,name,artifactId,runId,sha,repositoryId){
 assert.equal(id(String(artifact.id)),artifactId);assert.equal(artifact.name,name);assert.equal(artifact.expired,false);
 assert.match(artifact.digest??'',/^sha256:[a-f0-9]{64}$/);assert.ok(Number.isSafeInteger(artifact.size_in_bytes)&&artifact.size_in_bytes>0);
 assert.equal(String(artifact.workflow_run?.id),runId);assert.equal(artifact.workflow_run.head_sha,sha);
 if(repositoryId!==undefined){
  assert.equal(artifact.workflow_run.repository_id,repositoryId);assert.equal(artifact.workflow_run.head_repository_id,repositoryId);
 }
 return {id:artifactId,digest:artifact.digest,bytes:artifact.size_in_bytes};
}

export async function selectRehearsal(env,fetcher=fetch){
 const input=reuseInputs(env);assert.ok(input);
 const {recovery,eligibility}=await selectEvidence(env,input,fetcher);
 assert.equal(input.verification.artifactZipSha256,recovery.digest.slice(7));
 assert.equal(input.verification.zipBytes,recovery.bytes);
 return {input,recovery,eligibility};
}

async function selectEvidence(env,input,fetcher){
 await currentProtectedHead(env,fetcher);
 const [run,attempt,artifact,receipt]=await Promise.all([
  github(env,'/actions/runs/'+input.runId,fetcher),
  github(env,'/actions/runs/'+input.runId+'/attempts/'+input.attempt,fetcher),
  github(env,'/actions/artifacts/'+input.artifactId,fetcher),
  github(env,'/actions/artifacts/'+input.receiptId,fetcher)
 ]);
 checkOrigin(run,attempt,input,env.GITHUB_SHA,'success');
 const suffix=input.runId+'-'+input.attempt;
 const recovery=artifactRecord(artifact,'kingdom-recovery-'+suffix,input.artifactId,input.runId,env.GITHUB_SHA,run.repository.id);
 const eligibility=artifactRecord(receipt,'kingdom-rehearsal-'+suffix,input.receiptId,input.runId,env.GITHUB_SHA,run.repository.id);
 return {recovery,eligibility,artifact,run};
}

function checkOrigin(run,attempt,input,sourceSha,conclusion){
 for(const item of [run,attempt]){
  assert.equal(String(item.id),input.runId);assert.equal(String(item.run_attempt),input.attempt);
  assert.equal(item.path,'.github/workflows/production-release.yml');assert.equal(item.event,'workflow_dispatch');
  assert.equal(item.head_branch,branch);assert.equal(item.head_sha,sourceSha);
  assert.equal(item.repository?.full_name,repository);assert.equal(item.head_repository?.full_name,repository);
  assert.equal(item.head_repository.id,item.repository.id);
  assert.equal(item.status,'completed');assert.equal(item.conclusion,conclusion);
 }
}

export async function selectRecoveryArchive(env,fetcher=fetch){
 const input=recoveryArchiveInputs(env);
 await currentProtectedHead(env,fetcher);
 const origin='/actions/runs/'+input.runId;
 const attemptPath=origin+'/attempts/'+input.attempt;
 const [run,attempt,artifact,jobs]=await Promise.all([
  github(env,origin,fetcher),github(env,attemptPath,fetcher),
  github(env,'/actions/artifacts/'+input.artifactId,fetcher),github(env,attemptPath+'/jobs?per_page=100',fetcher)
 ]);
 assert.ok(['success','failure'].includes(run.conclusion));
 checkOrigin(run,attempt,input,input.sourceSha,run.conclusion);
 assert.ok(Array.isArray(jobs.jobs)&&jobs.total_count===jobs.jobs.length);
 const exactJob=(name,conclusion)=>{
  const matches=jobs.jobs.filter(job=>job.name===name);assert.equal(matches.length,1);
  const [job]=matches;
  assert.equal(String(job.run_id),input.runId);assert.equal(String(job.run_attempt),input.attempt);
  assert.equal(job.head_sha,input.sourceSha);assert.equal(job.status,'completed');assert.equal(job.conclusion,conclusion);
  return job.steps;
 };
 const safety=exactJob('safety','success');
 const steps=exactJob('release',run.conclusion);
 const expectStep=(list,name,conclusion)=>{
  const matches=list.filter(step=>step.name===name);assert.equal(matches.length,1);
  assert.equal(matches[0].status,'completed');assert.equal(matches[0].conclusion,conclusion);
 };
 expectStep(safety,'Verify protected branch, owner approval rule and successful exact-commit checks','success');
 expectStep(safety,'Validate owner rehearsal reuse intent','success');
 for(const name of ['Authorize image release inside the protected production environment',
  'Authenticate retained exact-image candidate and registry before recovery','Verify game target and empty staging before recovery without signing credentials',
  'Run private backup and isolated restored-copy job; independently export encrypted recovery','Retain encrypted recovery backup before any deployment',
  'Verify exact uploaded recovery receipt is visible through authenticated GitHub API','Independently download and verify retained recovery artifact'])expectStep(steps,name,'success');
 expectStep(steps,'Seal successful image rehearsal eligibility',run.conclusion);
 expectStep(steps,'Retain signed image rehearsal eligibility receipt',run.conclusion==='success'?'success':'skipped');
 for(const name of ['Promote only after every backup gate; verify health and saved realm',
  'Promote the exact image from the separately approved rehearsal'])expectStep(steps,name,'skipped');
 if(run.conclusion==='failure')assert.equal(steps.filter(step=>step.conclusion==='failure').length,1);
 const recovery=artifactRecord(artifact,'kingdom-recovery-'+input.runId+'-'+input.attempt,input.artifactId,input.runId,input.sourceSha,run.repository.id);
 return {artifact,run,recovery};
}

export function archiveVerificationDeadline(encoded,pem,{input,recovery},source,now=Date.now()){
 const signed=readSignedProof(encoded,pem);
 assert.equal(signed.protocol,receiptProtocol);assert.equal(signed.repository,repository);assert.equal(signed.branch,branch);
 assert.equal(signed.sha,source);assert.equal(signed.runId,input.runId);assert.equal(signed.attempt,input.attempt);
 assert.deepEqual(signed.archive,recovery);
 assert.match(signed.image?.manifestDigest??'',/^sha256:[0-9a-f]{64}$/);
 const cutoff=rehearsalDeadline(signed.createdAt)-readinessWindowMs;
 assert.ok(Date.parse(signed.createdAt)<=now&&cutoff>now,'The original rehearsal verification window has closed.');
 return {signed,cutoff};
}

export async function archiveDownloadURL(env,artifactId,fetcher=fetch){
 const response=await githubRequest(env,'/actions/artifacts/'+id(artifactId)+'/zip',fetcher,'manual');
 await response.body?.cancel();
 assert.equal(response.status,302,'GitHub did not issue an authenticated artifact redirect.');
 const url=new URL(response.headers.get('location'));
 assert.equal(url.protocol,'https:');assert.ok(!url.username&&!url.password&&!url.port&&!url.hash);
 assert.match(url.hostname,/^[a-z0-9]+\.blob\.core\.windows\.net$/);
 return url.href;
}

async function prepareArchiveVerification(env,folder){
 const recoveryOnly=env.KINGDOM_IMAGE_OPERATION==='archive-authenticate';
 const selected=recoveryOnly?await selectRecoveryArchive(env):await selectEvidence(env,archiveInputs(env),fetch);
 const {artifact,run,recovery,eligibility}=selected;
 assert.ok(recovery.bytes<=maxArchiveBytes&&(!eligibility||eligibility.bytes<=65536));
 const {bavail,bsize}=await statfs(env.RUNNER_TEMP);
 assert.ok(bavail*bsize>recovery.bytes+1024**3,'Insufficient verifier scratch for the exact encrypted ZIP.');
 await mkdir(folder,{mode:0o700});
 await writeFile(join(folder,'archive.json'),JSON.stringify(artifact),{flag:'wx',mode:0o600});
 await writeFile(join(folder,'run.json'),JSON.stringify(run),{flag:'wx',mode:0o600});
 await appendFile(env.GITHUB_OUTPUT,'run_id='+run.id+'\nsource_sha='+run.head_sha+'\n'+(eligibility?'receipt_id='+eligibility.id+'\n':''));
}

async function downloadArchiveForVerification(env,folder){
 const recoveryOnly=env.KINGDOM_IMAGE_OPERATION==='archive-authenticate';
 const input=recoveryOnly?recoveryArchiveInputs(env):archiveInputs(env);
 const artifact=JSON.parse(await readFile(join(folder,'archive.json'),'utf8'));
 const recovery=artifactRecord(artifact,'kingdom-recovery-'+input.runId+'-'+input.attempt,input.artifactId,input.runId,input.sourceSha??env.GITHUB_SHA);
 let cutoff=Date.now()+9*60_000;
 if(!recoveryOnly){
  const encoded=(await readFile(join(folder,receiptFile),'utf8')).trim();
  cutoff=archiveVerificationDeadline(encoded,env.KINGDOM_RELEASE_VERIFY_KEY,{input,recovery},env.GITHUB_SHA).cutoff;
 }
 await currentProtectedHead(env);
 const url=await archiveDownloadURL(env,recovery.id);
 // The temporary storage URL is used without the GitHub token and may not redirect.
 const remaining=cutoff-Date.now();assert.ok(remaining>0);
 await getFile(url,join(folder,'archive.zip'),{bytes:recovery.bytes,sha256:recovery.digest.slice(7)},{signal:AbortSignal.timeout(remaining)});
 await currentProtectedHead(env);
 if(!recoveryOnly)await writeFile(join(folder,'public.pem'),env.KINGDOM_RELEASE_VERIFY_KEY,{flag:'wx',mode:0o600});
}

const imageBinding=image=>({artifactId:image.artifactId,artifactDigest:image.artifactDigest,definitionDigest:image.definitionDigest,
 manifestDigest:image.candidate.manifestDigest,configDigest:image.candidate.configDigest,reference:image.candidate.reference});
const scopeFields=['projectId','environmentId','gameServiceId','workerServiceId','sourceHost','sourceDatabase','restoreHost','origin'];

function recoveryTarget(env){
 const databases=[env.RAILWAY_PG_SERVICE_ID,env.RAILWAY_VERIFY_PG_SERVICE_ID];
 for(const service of databases)assert.match(service??'',uuid);
 assert.notEqual(...databases);
 const bucket=env.KINGDOM_BACKUP_BUCKET,region=env.KINGDOM_BACKUP_REGION,pathStyle=env.KINGDOM_BACKUP_PATH_STYLE||'false';
 assert.match(bucket??'',/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/);
 assert.ok(region&&['true','false'].includes(pathStyle));
 return sha256(JSON.stringify({databases,bucket,region,pathStyle,endpoint:httpsOrigin(env.KINGDOM_BACKUP_ENDPOINT)}));
}

function checkManifest(saved,settings,env,actualCandidate){
 const {request,report,backupKey}=saved;
 assert.equal(request.sha,settings.sha);assert.equal(request.candidateDigest,actualCandidate);
 assert.deepEqual(fields(request,scopeFields),fields(settings,scopeFields));
 assert.equal(request.mode,'prepare');assert.equal(request.reusable,true);assert.equal(request.copy,copyName(request.jobId));
 assert.equal(request.backupRecipient,env.KINGDOM_BACKUP_RECIPIENT);
 httpsOrigin(request.backupOrigin);
 assert.equal(backupKey,'kingdom-releases/'+settings.sha+'/'+request.jobId+'/realm.dump.age');
 assert.equal(Object.hasOwn(request,'urls'),false);checkJobReport(report,request);
 return saved;
}

export async function readRehearsalArchive(folder){
 const bytes=await readFile(join(folder,'backup-manifest.json'));
 assert.ok(bytes.length<=100000);
 const saved=JSON.parse(bytes);
 assert.deepEqual(await fileDigest(join(folder,'realm.dump.age')),{sha256:saved.report.backup.encryptedSha256,bytes:saved.report.backup.encryptedBytes},'Rehearsal ciphertext changed.');
 return {saved,manifestDigest:sha256(bytes)};
}

export async function makeReceipt(env,{fetcher=fetch,now=Date.now}={}){
 assert.equal(recordsRehearsal(env),true);
 await currentProtectedHead(env,fetcher);
 const settings=releaseInputs(env),folder=join(env.RUNNER_TEMP,'verified-backup');
 const image=JSON.parse(await readFile(join(env.RUNNER_TEMP,'verified-image-candidate.json'),'utf8'));
 const target=JSON.parse(await readFile(join(env.RUNNER_TEMP,'verified-image-target.json'),'utf8'));
 const {saved,manifestDigest}=await readRehearsalArchive(folder);
 checkManifest(saved,settings,env,await candidateDigest());
 assert.ok(saved.request.jobId.startsWith(settings.id+'_'));
 assert.equal(target.sha,settings.sha);assert.equal(target.jobId,settings.id);assert.equal(target.definitionDigest,image.definitionDigest);
 assert.ok(rehearsalDeadline(saved.request.createdAt)>now()+readinessWindowMs,'The rehearsal has no safe pre-deploy window left.');
 const row=await waitForRecoveryArtifact(env,{fetcher,now});
 const archive=artifactRecord(row,'kingdom-recovery-'+env.GITHUB_RUN_ID+'-'+env.GITHUB_RUN_ATTEMPT,env.KINGDOM_RECOVERY_ARTIFACT_ID,env.GITHUB_RUN_ID,settings.sha);
 return {protocol:receiptProtocol,repository,branch,runId:env.GITHUB_RUN_ID,attempt:env.GITHUB_RUN_ATTEMPT,
  sha:settings.sha,createdAt:saved.request.createdAt,jobId:saved.request.jobId,manifestDigest,archive,image:imageBinding(image),
  targetDigest:target.runningTargetDigest,rollbackSourceDigest:target.rollbackSourceDigest,recoveryTargetDigest:recoveryTarget(env)};
}

export function checkRehearsal({encoded,selection,image,target,archive,settings,env,actualCandidate,now=Date.now()}){
 const receipt=readSignedProof(encoded,env.KINGDOM_RELEASE_VERIFY_KEY);
 assert.equal(receipt.protocol,receiptProtocol);assert.equal(receipt.repository,repository);assert.equal(receipt.branch,branch);
 const {input,recovery}=selection;
 assert.equal(receipt.runId,input.runId);assert.equal(receipt.attempt,input.attempt);assert.equal(receipt.sha,settings.sha);
 assert.deepEqual(receipt.archive,recovery);assert.deepEqual(receipt.image,imageBinding(image));
 assert.match(receipt.targetDigest,digest);assert.match(receipt.rollbackSourceDigest,digest);
 assert.equal(receipt.targetDigest,target.runningTargetDigest,'Running target or rollback deployment changed.');
 assert.equal(receipt.rollbackSourceDigest,target.rollbackSourceDigest,'Configured rollback image or source changed.');
 assert.equal(receipt.recoveryTargetDigest,recoveryTarget(env),'Configured recovery cluster or archive store changed.');
 assert.equal(receipt.manifestDigest,archive.manifestDigest);
 const {request,report}=checkManifest(archive.saved,settings,env,actualCandidate);
 assert.equal(receipt.createdAt,request.createdAt);assert.equal(receipt.jobId,request.jobId);
 assert.ok(request.jobId.startsWith('gh_'+input.runId+'_'+input.attempt+'_'));
 const expiresAt=rehearsalDeadline(request.createdAt);
 assert.ok(Date.parse(request.createdAt)<=now&&expiresAt>now+readinessWindowMs,'Insufficient original rehearsal freshness for pre-deploy.');
 const verification=input.verification;
 assert.match(verification.pgRestore??'',/^pg_restore \(PostgreSQL\) 18\.[0-9]+$/);
 assert.deepEqual(fields(verification,['artifactZipSha256','zipBytes','sourceSha','jobId','recipient','ciphertextSha256','ciphertextBytes','plaintextSha256','plaintextBytes']),{
  artifactZipSha256:recovery.digest.slice(7),zipBytes:recovery.bytes,sourceSha:request.sha,jobId:request.jobId,recipient:request.backupRecipient,
  ciphertextSha256:report.backup.encryptedSha256,ciphertextBytes:report.backup.encryptedBytes,plaintextSha256:report.backup.sha256,plaintextBytes:report.backup.bytes
 },'The owner verification must describe this exact archive.');
 return {expiresAt,proof:{createdAt:request.createdAt,sourceState:report.rehearsal.sourceState,copyIdentity:report.rehearsal.copyIdentity,receiptSha256:sha256(encoded)}};
}

export async function loadRehearsal(env,settings,image,target,actualCandidate){
 const selection=await selectRehearsal(env);
 const folder=join(env.RUNNER_TEMP,'verified-backup');
 const encoded=(await readFile(join(env.RUNNER_TEMP,'rehearsal-eligibility',receiptFile),'utf8')).trim();
 const archive=await readRehearsalArchive(folder);
 return {...checkRehearsal({encoded,selection,image,target,archive,settings,env,actualCandidate}),saved:archive.saved};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
 try{
  const env=process.env;
  if(process.argv[2]==='seal'){
   const receipt=await makeReceipt(env);
   await writeFile(join(env.RUNNER_TEMP,receiptFile),signProof(receipt,env.KINGDOM_RELEASE_SIGNING_KEY),{flag:'wx',mode:0o600});
   if(env.GITHUB_STEP_SUMMARY){
    const deadline=new Date(rehearsalDeadline(receipt.createdAt)-readinessWindowMs).toISOString();
    await appendFile(env.GITHUB_STEP_SUMMARY,'Rehearsal archive '+receipt.archive.id+' must reach the protected promotion admission check before '+deadline+'. Complete owner verification and allow time for approval and runner setup before that cutoff.\n');
   }
  }else if(process.argv[2]==='select'){
   const {input}=await selectRehearsal(env);
   await appendFile(env.GITHUB_OUTPUT,'run_id='+input.runId+'\narchive_id='+input.artifactId+'\nreceipt_id='+input.receiptId+'\n');
  }else if(process.argv[2]==='validate-archive'){
   if(env.KINGDOM_IMAGE_OPERATION==='archive-authenticate')recoveryArchiveInputs(env);
   else if(env.KINGDOM_EXPECTED_RECIPIENT)recipientInputs(env);
   else archiveInputs(env);
  }
  else if(process.argv[2]==='select-archive'){await prepareArchiveVerification(env,join(env.RUNNER_TEMP,'native-rehearsal'));}
  else if(process.argv[2]==='download-archive'){await downloadArchiveForVerification(env,join(env.RUNNER_TEMP,'native-rehearsal'));}
  else{assert.equal(process.argv[2],'validate');recordsRehearsal(env);reuseInputs(env);}
  console.log('REHEARSAL_GATE: PASS');
 }catch{console.error('REHEARSAL_GATE: FAIL');process.exitCode=1;}
}
