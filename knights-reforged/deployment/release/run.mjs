// Approved GitHub environment only. Railway control uses documented HTTPS
// deployments. No SSH, remote shell, public PostgreSQL or TOFU is used.
import assert from 'node:assert/strict';
import {randomBytes,createHash,createPrivateKey,createPublicKey} from 'node:crypto';
import {readFile,writeFile,mkdir,mkdtemp,cp,rm} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {spawn} from 'node:child_process';
import {releaseInputs} from './guard.mjs';
import {candidateDigest} from './candidate.mjs';
import {backupDumpWindowMs,checkRequest,checkJobReport,checkGrantExpiry,copyName,logicalArtifactLimitBytes,logicalCiphertextLimitBytes,logicalObjectPrefix,protocol,releaseBudget,requestLifetimeMs,reportDeadline} from './protocol.mjs';
import {getFile,getReport,fileDigest} from './transfer.mjs';
import {recoveryStore} from './store.mjs';
import {readSignedProof,signProof} from './proof.mjs';
import {verifyQueuedDeployment,waitForWorkerCompletion} from './deployment.mjs';
import {uploadSource} from './upload.mjs';
import {canonical,checkImageApproval,imageRegistrySetup,imageRegistryCredentials} from './image-policy.mjs';
import {authenticateImage,command as imageCommand,readImageArtifact,registryClient,verifyBootstrapRuntime} from './image.mjs';
import {deployImage,preflightImageTarget,verifyImageDeployment} from './image-deploy.mjs';
import {railwayClient} from './registrar-config.mjs';
import {currentProtectedHead,loadRehearsal,readinessWindowMs,recordsRehearsal,reuseInputs} from './rehearsal.mjs';
import {applicationInputs,checkCompatibleChange,readApplicationPoint,readApplicationRecovery,readCompatibleReview,readProtectedLogical,recoveryPointReceipt,recoveryPointReceiptEntry,restoreEvidenceFloor} from './application-authority.mjs';
import {applicationAdmissionMs,applicationBootstrapProfile,applicationCoverageDeadline,applicationProofDeadline,bootstrapReverseReserveMs,applicationProofProtocol,checkApplicationDiff,checkApplicationProof,checkGabeTree,
 gabeProductPaths,gabeRecoveryProfile,imageRollbackPin,isCompatibleApplication,recoveryPointProfile,riskBasedApplicationProfile,snapshotMinRemainingMs} from './application-policy.mjs';
import {waitForRecoveryArtifact} from './wait-recovery-artifact.mjs';
import {checkLogicalCost,checkLogicalRunnerSpace} from './logical-cost.mjs';
import {bootstrapPredecessor} from './rollback-proof.mjs';

const base=new URL('../../',import.meta.url).pathname;
const failureCategories=new WeakMap();
const categories=new Set(['WORKER_VARIABLE_STAGING','WORKER_UPLOAD','DEPLOYMENT_IDENTITY','BACKUP_RESTORE_VERIFICATION',
 'RECOVERY_PROOF_PREPARATION','GAME_VARIABLE_STAGING','GAME_UPLOAD','GAME_DEPLOYMENT_IDENTITY','IMAGE_CANDIDATE_VERIFICATION','GAME_IMAGE_DEPLOYMENT']);
async function during(category,operation){
 if(!categories.has(category))throw new Error('Unknown release operation.');
 try{return await operation();}
 catch(error){
  if(failureCategories.has(error))throw error;
  // Classify only this controller's boundaries. Never retain or inspect the
  // provider's error, message, properties, stack, or causal exception.
  const failure=new Error('Release operation failed.');
  failureCategories.set(failure,category);throw failure;
 }
}
function command(executable,args,{cwd=base}={}){
 return new Promise((resolve,reject)=>{
  const child=spawn(executable,args,{cwd,stdio:['ignore','pipe','pipe'],timeout:120000});let output='';
  child.stderr.resume();child.stdout.on('data',chunk=>{output+=chunk;if(output.length>2000000)child.kill();});
  child.once('error',()=>reject(new Error('Authenticated release control failed.')));
  child.once('close',code=>code===0?resolve(output):reject(new Error('Authenticated release control failed; promotion stopped.')));
 });
}
async function main(){
 const startedAt=Date.now();
 process.umask(0o077);
 const mode=process.argv[2];assert.ok(['prepare','promote','application','logical','logical-check'].includes(mode));
 const settings=releaseInputs(process.env);
 const reuse=reuseInputs(process.env);
 const record=recordsRehearsal(process.env);
 const application=applicationInputs(process.env);
 assert.equal(Boolean(application),['application','logical','logical-check'].includes(mode));
 const gabe=application?.profile===gabeRecoveryProfile;
 const routine=isCompatibleApplication(application?.profile);
 const bootstrap=application?.profile===applicationBootstrapProfile;
 const capture=application?.profile===recoveryPointProfile;
 if(bootstrap){
  assert.equal(process.env.KINGDOM_RELEASE_BOOTSTRAP_SHA,settings.sha);
  assert.equal(application.baselineSha,bootstrapPredecessor.sourceSha);
  assert.equal(application.baselineImage,bootstrapPredecessor.imageReference);
  assert.equal(application.baselineDeploymentId,bootstrapPredecessor.deploymentId);
 }
 if(capture)assert.equal(process.env.KINGDOM_LOGICAL_RECOVERY_POINT_ENABLED,'true');
 if(bootstrap||capture||application?.profile===riskBasedApplicationProfile)
  assert.equal(process.env.KINGDOM_BACKUP_KEY_VERIFIED,'true','Owner backup key verification is required.');
 if(routine&&!bootstrap)assert.equal(process.env.KINGDOM_COMPATIBLE_RELEASE_ENABLED,'true','Compatible application releases have not been enabled.');
 const logicalOnly=mode==='logical'||mode==='logical-check';
 if(logicalOnly)assert.ok((gabe&&!application.logical)||capture);
 assert.ok(!reuse||(mode==='promote'&&settings.gameTransport==='oci-image-v1'));
 assert.ok(!record||(mode==='prepare'&&settings.gameTransport==='oci-image-v1'));
 assert.ok(process.env.RAILWAY_TOKEN&&!process.env.RAILWAY_API_TOKEN,'Use the dedicated project/environment token.');
 let privateKey;
 if(!logicalOnly){
  privateKey=createPrivateKey(process.env.KINGDOM_RELEASE_SIGNING_KEY);
  assert.equal(privateKey.asymmetricKeyType,'ed25519');
  assert.deepEqual(createPublicKey(privateKey).export({type:'spki',format:'der'}),createPublicKey(process.env.KINGDOM_RELEASE_VERIFY_KEY).export({type:'spki',format:'der'}),'Release signing and verification keys differ.');
 }
 let image,imageTargetDigest,registrySetup,imageTarget,baseline;
 if(settings.gameTransport==='oci-image-v1')image=await during('IMAGE_CANDIDATE_VERIFICATION',async()=>{
  const approval=JSON.parse(await readFile(join(process.env.RUNNER_TEMP,'verified-image-candidate.json'),'utf8'));
  checkImageApproval(approval,{sourceSha:settings.sha,candidate:await candidateDigest(),reference:approval.candidate.reference,digest:approval.candidate.manifestDigest,identity:approval.candidate.identity});
  assert.equal(approval.artifactId,process.env.KINGDOM_IMAGE_ARTIFACT_ID);assert.equal(approval.candidate.prepareRunId,process.env.KINGDOM_IMAGE_RUN_ID);assert.equal(approval.candidate.manifestDigest,process.env.KINGDOM_IMAGE_MANIFEST_DIGEST);
  const target=JSON.parse(await readFile(join(process.env.RUNNER_TEMP,'verified-image-target.json'),'utf8'));
  imageTarget=target;
  registrySetup=imageRegistrySetup(process.env);assert.equal(target.registrySetup,registrySetup);
  assert.equal(target.sha,settings.sha);assert.equal(target.jobId,settings.id);assert.equal(target.definitionDigest,approval.definitionDigest);
  assert.ok(Number.isFinite(target.checkedAt)&&target.checkedAt<=Date.now()+10000&&
   target.expiresAt>target.checkedAt&&target.expiresAt-target.checkedAt<=2700000);
  assert.match(target.runningTargetDigest,/^[a-f0-9]{64}$/);imageTargetDigest=target.runningTargetDigest;
  if(mode==='prepare')assert.ok(target.expiresAt>Date.now());
  else{
   if(routine){
    // This protected job already pulled and probed the exact immutable image.
    // Recheck the registry binding without pulling its layers a second time.
    assert.ok(target.expiresAt>Date.now());
    const registry=registryClient(process.env.KINGDOM_IMAGE_REGISTRY_READ_TOKEN);
    await registry.privatePackage();
    const manifest=await registry.manifest(approval.candidate.manifestDigest);
    assert.equal(manifest.value.config.digest,approval.candidate.configDigest);
   }else if(!logicalOnly)await authenticateImage(approval,process.env);
   // The original preflight identifies the unchanged baseline. A long recovery
   // may outlive its lease. Authenticate the same target again before signing;
   // deployImage still re-reads and compares it at the mutation boundary.
   baseline=await preflightImageTarget({...settings,registrySetup},approval,{token:process.env.RAILWAY_TOKEN});
   assert.equal(createHash('sha256').update(baseline.baseline).digest('hex'),imageTargetDigest);
   if(reuse||application)assert.equal(createHash('sha256').update(canonical(baseline.source)).digest('hex'),target.rollbackSourceDigest);
  }
  return approval;
 });
 const store=application&&mode!=='logical'&&!bootstrap?undefined:recoveryStore(),out=process.env.GITHUB_WORKSPACE+'/.release-artifacts';
 await mkdir(out,{recursive:true,mode:0o700});
 const railwayArgs=['--project',settings.projectId,'--environment',settings.environmentId];
 const deploy=async(service,root=process.env.GITHUB_WORKSPACE)=>{
  const upload=()=>uploadSource({spawn,root,projectId:settings.projectId,environmentId:settings.environmentId,serviceId:service,sha:settings.sha,worker:service===settings.workerServiceId,
   log:event=>console.log('RELEASE_UPLOAD: '+JSON.stringify(event))});
  const queued=await during(service===settings.workerServiceId?'WORKER_UPLOAD':'GAME_UPLOAD',upload);
  return during(service===settings.workerServiceId?'DEPLOYMENT_IDENTITY':'GAME_DEPLOYMENT_IDENTITY',()=>verifyQueuedDeployment(queued,{projectId:settings.projectId,environmentId:settings.environmentId,serviceId:service},{token:process.env.RAILWAY_TOKEN}));
 };
 const stage=async(service,values)=>{
  const apply=()=>command('railway',['variable','set',...railwayArgs,'--service',service,'--skip-deploys',...Object.entries(values).map(([key,value])=>key+'='+value)]);
  await during(service===settings.workerServiceId?'WORKER_VARIABLE_STAGING':'GAME_VARIABLE_STAGING',apply);
 };
 async function requestJob(jobMode,expectedRecovery){
  const jobId=settings.id+'_'+randomBytes(16).toString('hex');
  const prefix=jobMode==='logical'?logicalObjectPrefix(settings.sha,jobId):'kingdom-releases/'+settings.sha+'/'+jobId+'/';
  const reportKey=prefix+jobMode+'.json',backupKey=prefix+'realm.dump.age';
  const reportPut=await store.grant(reportKey,'PUT',jobMode),reportGet=await store.grant(reportKey,'GET',jobMode);
  const exporting=jobMode==='prepare'||jobMode==='logical';
  const urls={reportPut,...(exporting?{backupPut:await store.grant(backupKey,'PUT',jobMode),backupGet:await store.grant(backupKey,'GET',jobMode)}:{})};
  const fingerprint=await candidateDigest(),createdAt=Date.now(),expiresAt=createdAt+requestLifetimeMs(jobMode);
  if(exporting)await during('BACKUP_RESTORE_VERIFICATION',()=>{
   assert.ok(createdAt-startedAt<releaseBudget.controllerSetupMs,'Controller preparation setup deadline reached.');
  });
  const reusable=jobMode==='prepare'&&record;
  const request=checkRequest({protocol,mode:jobMode,jobId,sha:settings.sha,candidateDigest:fingerprint,...(reusable?{reusable:true}:{}),
   ...(expectedRecovery?{expectedSourceState:expectedRecovery.sourceState,expectedSourceClusterDigest:expectedRecovery.sourceClusterDigest}:{}),
   createdAt:new Date(createdAt).toISOString(),expiresAt:new Date(expiresAt).toISOString(),
   projectId:settings.projectId,environmentId:settings.environmentId,gameServiceId:settings.gameServiceId,workerServiceId:settings.workerServiceId,
   sourceHost:settings.sourceHost,sourceDatabase:settings.sourceDatabase,restoreHost:settings.restoreHost,
   origin:settings.origin,backupOrigin:new URL(reportPut).origin,backupRecipient:process.env.KINGDOM_BACKUP_RECIPIENT,
   copy:copyName(jobId),urls});
  checkGrantExpiry(reportGet,expiresAt,jobMode);
  // The same absolute request clock covers staging, upload, startup, worker
  // completion and report retrieval. Polling and retries cannot renew it.
  const deadline=reportDeadline(request);
  // Runtime-only grants are never put into image layers or recovery artifacts.
  await stage(settings.workerServiceId,{KINGDOM_RELEASE_WORKER:'1',KINGDOM_RELEASE_JOB_REQUEST:Buffer.from(JSON.stringify(request)).toString('base64url')});
  // A whitelisted, standalone source bundle cannot inherit the game's start,
  // migration, healthcheck or legacy config file. No local dependencies/secrets.
  const bundle=await mkdtemp(join(process.env.RUNNER_TEMP,'kingdom-worker-'));
  let deploymentId;
  try{
   for(const path of ['package.json','package-lock.json','tsconfig.json','src','public','views','migrations','rulesets',
    'deployment/privacy/journal-server.mjs','deployment/privacy/initialize-journal.mjs','deployment/privacy/fulfill.mjs','deployment/privacy/release-window.mjs','deployment/start.mjs','deployment/migrate.mjs','deployment/check-upgrade.mjs','deployment/environment.mjs',
    ...['worker','transfer','candidate','protocol','proof','image-policy','rehearsal-state','application-policy','application-state','application-catalog'].map(name=>'deployment/release/'+name+'.mjs'),
    ...['observation.mjs','observations.sql','register-verified.mjs','inspect-registrar.mjs'].map(name=>'deployment/release/retention/'+name)]){
    await mkdir(dirname(join(bundle,path)),{recursive:true});await cp(join(base,path),join(bundle,path),{recursive:true,errorOnExist:true,force:false});
   }
   await cp(join(base,'deployment/release/Dockerfile'),join(bundle,'Dockerfile'),{errorOnExist:true,force:false});
   await during('BACKUP_RESTORE_VERIFICATION',()=>{
    const latestStart=exporting?createdAt+backupDumpWindowMs:deadline-releaseBudget.receiptMs-releaseBudget.verifyCleanupMs;
    assert.ok(Date.now()<latestStart,'Private verification startup deadline reached.');
   });
   deploymentId=await deploy(settings.workerServiceId,bundle);
  }finally{await rm(bundle,{recursive:true,force:true});}
  console.log('Private verification job queued through the authenticated Railway deployment API.');
  await during('BACKUP_RESTORE_VERIFICATION',()=>waitForWorkerCompletion(deploymentId,{projectId:settings.projectId,environmentId:settings.environmentId,serviceId:settings.workerServiceId},
   {token:process.env.RAILWAY_TOKEN,deadline,onStatus:code=>console.log('PRIVATE_WORKER_COMPLETION: '+code)}));
  const report=await during('BACKUP_RESTORE_VERIFICATION',async()=>checkJobReport(await getReport(reportGet,{wait:true,deadline,onStatus:code=>console.log('PRIVATE_REPORT_READ: '+code)}),request));
  await during('DEPLOYMENT_IDENTITY',()=>{
   assert.ok(Date.now()<deadline,'Private verification receipt deadline reached.');
   assert.equal(report.workerDeploymentId,deploymentId,'Evidence came from a different worker deployment.');
  });
  return {request,report,backupKey};
 }
 let change,rollback,compatibilityReview,restoreFloor;
 async function verifyRoutinePredecessor(previous){
  const predecessorEnv={...process.env,GITHUB_SHA:application.baselineSha,
   KINGDOM_IMAGE_RUN_ID:previous.image.candidate.prepareRunId,KINGDOM_IMAGE_ARTIFACT_ID:previous.image.artifactId,
   KINGDOM_IMAGE_MANIFEST_DIGEST:previous.image.candidate.manifestDigest};
  const options={expectedCandidate:previous.candidateDigest};
  const prior=await readImageArtifact(predecessorEnv,{...options,minRetainedUntil:Date.now()+(bootstrap?bootstrapReverseReserveMs:applicationAdmissionMs)+snapshotMinRemainingMs});
  assert.deepEqual(prior,previous.image,'The authenticated immediate rollback artifact differs from the signed running image.');
  await authenticateImage(prior,predecessorEnv,options);
  if(bootstrap){
   assert.deepEqual(imageRollbackPin(prior),{prepareRunId:bootstrapPredecessor.prepareRunId,artifactId:bootstrapPredecessor.imageArtifactId,
    artifactDigest:bootstrapPredecessor.artifactZipDigest,candidateDigest:bootstrapPredecessor.candidateDigest});
   await verifyBootstrapRuntime(prior.candidate.reference,image.candidate.reference,
    {registry:registryClient(process.env.KINGDOM_IMAGE_REGISTRY_READ_TOKEN)});
  }
  return imageRollbackPin(prior);
 }
 async function applicationRecovery(){
  assert.equal(registrySetup,'preconfigured');
  assert.equal(baseline.source.image,application.baselineImage);
  const variable=name=>baseline.releaseVariables[name]?.value;
  assert.equal(variable('KINGDOM_RELEASE_SHA'),application.baselineSha);
  assert.equal(variable('KINGDOM_RELEASE_IMAGE_REFERENCE'),application.baselineImage);
  if(gabe||routine||capture){
   const [active]=JSON.parse(baseline.baseline).activeDeployments;
   assert.equal(gabe?process.env.KINGDOM_GABE_ROLLBACK_DEPLOYMENT:application.baselineDeploymentId,active.id,'The reviewed rollback deployment is no longer running.');
   if(routine||capture){
    const deployment=await verifyImageDeployment(active.id,baseline.target,application.baselineImage,{api:railwayClient(process.env.RAILWAY_TOKEN)});
    assert.equal(deployment.status,'SUCCESS');
   }
  }
  // A historical signature identifies the rollback image without authorizing
  // another deployment of that image. The current admission is separate.
  const previous=readSignedProof(variable('KINGDOM_RELEASE_BACKUP_PROOF'),process.env.KINGDOM_RELEASE_VERIFY_KEY);
  assert.ok(['kingdom-release-proof-v3',applicationProofProtocol].includes(previous.protocol));
  assert.equal(previous.sha,application.baselineSha);
  const priorImage=previous.image.candidate;
  checkImageApproval(previous.image,{sourceSha:application.baselineSha,candidate:previous.candidateDigest,
   reference:application.baselineImage,digest:priorImage.manifestDigest,identity:priorImage.identity});
  if(!routine){
   const rollbackManifest=await registryClient(process.env.KINGDOM_IMAGE_REGISTRY_READ_TOKEN).manifest(priorImage.manifestDigest);
   assert.equal(rollbackManifest.value.config.digest,priorImage.configDigest);
  }
  for(const key of ['projectId','environmentId','gameServiceId','sourceHost','sourceDatabase'])assert.equal(previous[key],settings[key]);
  const health=await fetch(settings.origin+'/healthz',{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8000)});
  assert.equal(health.status,200);const status=await health.json();assert.equal(status.status,'ready');assert.equal(status.commit,application.baselineSha);
  if(routine){
   if(application.profile===riskBasedApplicationProfile){
    assert.match(process.env.KINGDOM_RELEASE_BOOTSTRAP_SHA??'',/^[a-f0-9]{40}$/);
    await imageCommand('git',['merge-base','--is-ancestor',process.env.KINGDOM_RELEASE_BOOTSTRAP_SHA,application.baselineSha]);
   }
   const verifiedBootstrapSha=previous.protocol===applicationProofProtocol&&
    previous.application?.profile===applicationBootstrapProfile&&previous.application.direction==='forward'
    ?process.env.KINGDOM_RELEASE_BOOTSTRAP_SHA:undefined;
   change=await checkCompatibleChange(application,settings.sha,{verifiedBootstrapSha});
   compatibilityReview=await readCompatibleReview(application,change,process.env);
   rollback=await verifyRoutinePredecessor(previous);
  }else{
   await imageCommand('git',['merge-base','--is-ancestor',application.baselineSha,settings.sha]);
   if(gabe)checkGabeTree(application.baselineSha,await imageCommand('git',['ls-tree','-rz',settings.sha,'--',...gabeProductPaths],{trim:false,encoding:'buffer',maxBuffer:1024*1024}));
   else if(!capture)checkApplicationDiff(await imageCommand('git',['diff','--name-status','-z','--no-renames',application.baselineSha,settings.sha,'--'],{trim:false}));
  }
  await currentProtectedHead(process.env);
  const receipt=await readApplicationRecovery(application,settings,process.env);
  if(bootstrap||capture||application.profile===riskBasedApplicationProfile){
   restoreFloor=restoreEvidenceFloor(previous,process.env);
   assert.ok(Date.parse(receipt.recovery.createdAt)>=Date.parse(restoreFloor),'Independent recovery predates the current recovery boundary.');
  }
  return receipt;
 }
 async function retainedLogical(){
  const input=application.logical;
  const artifact=input?await readProtectedLogical(input,process.env):await waitForRecoveryArtifact(process.env,{logicalPoint:capture});
  const folder=process.env.RUNNER_TEMP+'/verified-backup';
  const retained=await readFile(folder+'/backup-manifest.json');
  assert.ok(retained.length>0&&retained.length<=65536);
  if(!input)assert.ok(retained.equals(await readFile(out+'/backup-manifest.json')),'Retained logical backup manifest differs from the independently exported report.');
  const {request,report,backupKey,applicationBinding}=JSON.parse(retained);
  assert.deepEqual(applicationBinding,logicalBinding(),'The backup belongs to a different approved game state or recovery receipt.');
  assert.equal(request.mode,'logical');assert.ok(request.jobId.startsWith((input?'gh_'+input.runId+'_1':settings.id)+'_'));
  for(const key of ['sha','projectId','environmentId','gameServiceId','workerServiceId','sourceHost','sourceDatabase','restoreHost','origin'])assert.equal(request[key],settings[key]);
  assert.equal(Object.hasOwn(request,'urls'),false);
  assert.equal(request.candidateDigest,await candidateDigest());
  assert.equal(request.backupRecipient,process.env.KINGDOM_BACKUP_RECIPIENT);
  assert.equal(backupKey,logicalObjectPrefix(settings.sha,request.jobId)+'realm.dump.age');
  checkJobReport(report,request);
  assert.ok(report.backup.encryptedBytes<=logicalCiphertextLimitBytes);
  assert.ok(artifact.size_in_bytes<=report.backup.encryptedBytes+logicalArtifactLimitBytes-logicalCiphertextLimitBytes);
  assert.deepEqual(await fileDigest(folder+'/realm.dump.age'),{sha256:report.backup.encryptedSha256,bytes:report.backup.encryptedBytes});
  return {backupArtifactId:String(artifact.id),backupArtifactDigest:artifact.digest,jobId:request.jobId,expiresAt:new Date(artifact.expires_at).toISOString(),
   capturedAt:report.logical.capturedAt,sourceState:report.logical.sourceState,sourceClusterDigest:report.sourceClusterDigest,recipient:report.backup.recipient,
   plaintextSha256:report.backup.sha256,ciphertextSha256:report.backup.encryptedSha256,plaintextBytes:report.backup.bytes,ciphertextBytes:report.backup.encryptedBytes};
 }
 function logicalBinding(){
  const {logical,...approved}=application;
  return {...approved,imageArtifactId:image.artifactId,imageDefinitionDigest:image.definitionDigest,runningTargetDigest:imageTargetDigest};
 }
 try{
  if(mode==='logical-check'){
   const point=await during('BACKUP_RESTORE_VERIFICATION',retainedLogical);
   if(capture)await writeFile(out+'/'+recoveryPointReceiptEntry,JSON.stringify(recoveryPointReceipt(settings,process.env.GITHUB_RUN_ID,point))+'\n',{mode:0o600,flag:'wx'});
   console.log('Independent retained logical backup verified without deployment.');
   return;
  }
  if(mode==='prepare'||mode==='logical'){
   const evidence=mode==='logical'?await during('RECOVERY_PROOF_PREPARATION',applicationRecovery):undefined;
   if(evidence)await during('BACKUP_RESTORE_VERIFICATION',async()=>{
    const retentionDays=await store.checkLogicalRetention();
    if(capture)assert.ok(retentionDays>=5,'Logical recovery point needs at least five days of bucket retention.');
    await checkLogicalRunnerSpace(process.env);
    const estimate=await checkLogicalCost(settings,process.env,retentionDays);
    console.log('LOGICAL_GUARDED_ESTIMATE_USD: '+estimate.guardedEstimate.toFixed(6));
    if(capture)await store.claimLogicalPoint({sourceSha:settings.sha,runId:process.env.GITHUB_RUN_ID});
   });
   const {request,report,backupKey}=await requestJob(mode,evidence?.recovery);
   await during('BACKUP_RESTORE_VERIFICATION',async()=>{
    const deadline=Date.now()+releaseBudget.controllerExportMs,signal=AbortSignal.timeout(releaseBudget.controllerExportMs);
    const grant=await store.grant(backupKey,'GET','export');
    signal.throwIfAborted();
    assert.ok(Date.now()<deadline,'Controller ciphertext export deadline reached.');
    checkGrantExpiry(grant,deadline,'export');
    await getFile(grant,out+'/realm.dump.age',{sha256:report.backup.encryptedSha256,bytes:report.backup.encryptedBytes},{signal});
    signal.throwIfAborted();
    assert.ok(Date.now()<deadline,'Controller evidence handoff deadline reached.');
    const {urls,...publicRequest}=request;
    await writeFile(out+'/backup-manifest.json',JSON.stringify({request:publicRequest,report,backupKey,
     ...(mode==='logical'?{applicationBinding:logicalBinding()}:{})},null,2),{signal});
    assert.ok(Date.now()<deadline,'Controller evidence handoff deadline reached.');
   });
   console.log(mode==='logical'?'Fresh logical backup independently exported and verified.':'Encrypted recovery independently exported and verified; isolated restored-copy migration/replay passed.');
   return;
  }
 function assertBootstrapReserve(point,recovery){
  const ends=applicationCoverageDeadline({profile:applicationBootstrapProfile,...point,recovery});
  assert.ok(ends-Date.now()>=bootstrapReverseReserveMs,'Original recovery coverage lacks room for forward and reverse admission.');
 }
 let checkedPoint,logical,routineRecovery;
  const {request,report,proof,rehearsalAdmissionDeadline}=await during('RECOVERY_PROOF_PREPARATION',async()=>{
   if(application){
    const recovered=await applicationRecovery();
    if(gabe)logical=await retainedLogical();
    checkedPoint=gabe?{logical}:await readApplicationPoint(application,settings,process.env);
    const issued=Date.now();
    if(routine)routineRecovery=recovered;
    const expires=applicationProofDeadline(issued,{profile:application.profile,...checkedPoint,recovery:recovered.recovery});
    if(bootstrap)assertBootstrapReserve(checkedPoint,recovered.recovery);
    const authorization={protocol:applicationProofProtocol,image,repository:'catillatio/test',branch:'release/production',approvalEnvironment:'production',
     ...Object.fromEntries(['sha','projectId','environmentId','gameServiceId','sourceHost','sourceDatabase','origin'].map(key=>[key,settings[key]])),
     ...(routine?{runId:process.env.GITHUB_RUN_ID}:{}),
     candidateDigest:await candidateDigest(),issuedAt:new Date(issued).toISOString(),expiresAt:new Date(expires).toISOString(),
     application:{baselineSha:application.baselineSha,baselineImage:application.baselineImage,schemaDigest:application.schemaDigest,
      ...checkedPoint,...(gabe?{profile:gabeRecoveryProfile}:{}),
      ...(routine?{profile:application.profile,direction:'forward',baselineDeploymentId:application.baselineDeploymentId,
       change,compatibilityDigest:application.compatibilityDigest,rollback,...(restoreFloor?{restoreFloor}:{})}:{}),
      recovery:{...Object.fromEntries(['createdAt','sourceState','sourceClusterDigest','preservationSha256'].map(key=>[key,recovered.recovery[key]])),
       ...(logical||routine?{recipient:recovered.authentication.recipient}:{}),
       archiveId:recovered.artifactId,authenticationArtifactId:application.receiptArtifactId,archiveZipSha256:recovered.authentication.artifactZipSha256}}};
    checkApplicationProof(authorization,{KINGDOM_RELEASE_IMAGE_REFERENCE:image.candidate.reference},Date.now());
    return {proof:signProof(authorization,privateKey),rehearsalAdmissionDeadline:expires};
   }
   assert.equal(process.env.KINGDOM_BACKUP_KEY_VERIFIED,'true','Verify owner-key decryption during a rehearsal before promotion.');
   const artifactId=reuse?.artifactId??process.env.KINGDOM_RECOVERY_ARTIFACT_ID;
   assert.match(artifactId??'',/^[1-9][0-9]{0,24}$/);
   const downloaded=process.env.RUNNER_TEMP+'/verified-backup';
   const actualCandidate=await candidateDigest();
   const rehearsal=reuse?await loadRehearsal(process.env,settings,image,imageTarget,actualCandidate):undefined;
   const saved=rehearsal?.saved??JSON.parse(await readFile(downloaded+'/backup-manifest.json','utf8'));
   const {request,report,backupKey}=saved;
   assert.equal(request.sha,settings.sha);assert.equal(request.projectId,settings.projectId);assert.equal(request.environmentId,settings.environmentId);
   assert.equal(request.gameServiceId,settings.gameServiceId);assert.equal(request.workerServiceId,settings.workerServiceId);
   assert.equal(request.sourceHost,settings.sourceHost);assert.equal(request.sourceDatabase,settings.sourceDatabase);assert.equal(request.restoreHost,settings.restoreHost);
   assert.equal(request.candidateDigest,actualCandidate);assert.equal(request.backupRecipient,process.env.KINGDOM_BACKUP_RECIPIENT);
   assert.equal(backupKey,'kingdom-releases/'+settings.sha+'/'+request.jobId+'/realm.dump.age');checkJobReport(report,request);
   if(!rehearsal)assert.deepEqual(await fileDigest(downloaded+'/realm.dump.age'),{sha256:report.backup.encryptedSha256,bytes:report.backup.encryptedBytes},'The retained Actions artifact differs from the verified recovery object.');
   if(rehearsal){
    await currentProtectedHead(process.env);
    assert.ok(rehearsal.expiresAt>Date.now()+readinessWindowMs,'Rehearsal aged out before the promotion claim.');
    await store.claimRehearsal(backupKey.replace(/realm\.dump\.age$/,'promotion-claim.json'),{attempt:settings.id,receiptSha256:rehearsal.proof.receiptSha256});
   }
   const issued=Date.now(),expires=Math.min(issued+3600000,rehearsal?.expiresAt??Infinity);
   if(rehearsal)assert.ok(expires>issued+readinessWindowMs,'Rehearsal aged out before promotion.');
   const proof=signProof({protocol:image?'kingdom-release-proof-v3':'kingdom-release-proof-v2',...(image?{image}:{}),repository:'catillatio/test',branch:'release/production',approvalEnvironment:'production',
    ...Object.fromEntries(['jobId','sha','candidateDigest','projectId','environmentId','gameServiceId','sourceHost','sourceDatabase','restoreHost','copy','origin'].map(key=>[key,request[key]])),
    backupSha256:report.backup.sha256,backupBytes:report.backup.bytes,encryptedSha256:report.backup.encryptedSha256,preservationSha256:report.restoredCopy.sha256,
    artifactId,independentRecoveryVerified:true,backupKeyVerified:true,...(rehearsal?{rehearsal:rehearsal.proof}:{}),
    issuedAt:new Date(issued).toISOString(),expiresAt:new Date(expires).toISOString()},privateKey);
   return {request,report,proof,rehearsalAdmissionDeadline:rehearsal?expires-readinessWindowMs:undefined};
  });
  const values={KINGDOM_AUTOMATED_RELEASES:'1',KINGDOM_RELEASE_SHA:settings.sha,KINGDOM_RESTORE_TEST_DATABASE:request?.copy??'',KINGDOM_RELEASE_BACKUP_PROOF:proof};
  const deploymentStarted=Date.now();
  let deploymentId;
  if(image){
   const verifyEvidence=async()=>{
    await currentProtectedHead(process.env);
    if(logical){
     const artifact=await readProtectedLogical(application.logical,process.env);
     assert.equal(String(artifact.id),logical.backupArtifactId);assert.equal(artifact.digest,logical.backupArtifactDigest);
     assert.equal(new Date(artifact.expires_at).toISOString(),logical.expiresAt);
    }else if(application){
     assert.deepEqual(await readApplicationPoint(application,settings,process.env),checkedPoint,'The recovery point changed before deployment.');
     if(routine){
      const [review,recovery]=await Promise.all([readCompatibleReview(application,change,process.env),readApplicationRecovery(application,settings,process.env)]);
      assert.deepEqual(review,compatibilityReview,'Compatibility review changed before deployment.');
      assert.deepEqual(recovery,routineRecovery,'Independent recovery evidence changed before deployment.');
      if(bootstrap)assertBootstrapReserve(checkedPoint,recovery.recovery);
     }
    }
   };
   if(bootstrap)await during('RECOVERY_PROOF_PREPARATION',async()=>{
    await verifyEvidence();
    assert.ok(Date.now()<rehearsalAdmissionDeadline,'Bootstrap authority expired before its one-time claim.');
    await store.claimBootstrap({fromDeploymentId:bootstrapPredecessor.deploymentId,toImage:image.candidate.reference,sourceSha:settings.sha,runId:process.env.GITHUB_RUN_ID});
   });
   Object.assign(values,{KINGDOM_RELEASE_ARTIFACT_KIND:'oci-image-v1',KINGDOM_RELEASE_IMAGE_REFERENCE:image.candidate.reference,KINGDOM_RELEASE_IMAGE_DIGEST:image.candidate.manifestDigest});
   deploymentId=await during('GAME_IMAGE_DEPLOYMENT',()=>deployImage({...settings,imageTargetDigest,registrySetup,rehearsalAdmissionDeadline,
    ...(reuse||application?{rollbackSourceDigest:imageTarget.rollbackSourceDigest}:{})},image,values,{credentials:imageRegistryCredentials(process.env),token:process.env.RAILWAY_TOKEN,
     ...(reuse||application?{verifyProtectedHead:verifyEvidence}:{}),...(logical||routine?{verifyBeforeMutation:verifyEvidence}:{}),verifyEveryMutation:bootstrap,log:code=>console.log('IMAGE_RELEASE: '+code)}));
  }else{
   await stage(settings.gameServiceId,values);deploymentId=await deploy(settings.gameServiceId);
  }
  let healthy=false;
  const readinessDeadline=application?rehearsalAdmissionDeadline:reuse?Date.now()+readinessWindowMs:Infinity;
  for(let attempt=0;attempt<(reuse?Infinity:120)&&Date.now()<readinessDeadline;attempt++){
   const recent=JSON.parse(await command('railway',['deployment','list',...railwayArgs,'--service',settings.gameServiceId,'--json','--limit','10']));
   const deployment=recent.find(item=>item.id===deploymentId);
   assert.ok(Array.isArray(recent),'Deployment evidence is unavailable.');
   if(deployment)assert.ok(!['FAILED','CRASHED','REMOVED','REMOVING','SKIPPED'].includes(deployment.status),'Exact production deployment failed; stop without database rollback.');
   try{
    const response=await fetch(settings.origin+'/healthz',{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8000)});
    const health=await response.json();if(response.ok&&health.status==='ready'&&health.release==='phase4.7'&&health.commit===settings.sha&&deployment?.status==='SUCCESS'){healthy=true;break;}
   }catch{}
   await new Promise(resolve=>setTimeout(resolve,5000));
  }
  assert.ok(healthy,'Exact-release health verification failed. Use the documented code rollback.');
  if(image)await during('GAME_DEPLOYMENT_IDENTITY',async()=>{
   const d=await verifyImageDeployment(deploymentId,{projectId:settings.projectId,environmentId:settings.environmentId,serviceId:settings.gameServiceId},image.candidate.reference,{api:railwayClient(process.env.RAILWAY_TOKEN)});
   assert.equal(d.status,'SUCCESS');
  });
  const post=application?undefined:await requestJob('verify');
  if(post)await during('BACKUP_RESTORE_VERIFICATION',()=>{assert.ok(post.report.accounts>=report.accounts);assert.equal(post.report.sourceClusterDigest,report.sourceClusterDigest);});
  const login=await fetch(settings.origin+'/login',{redirect:'error',signal:AbortSignal.timeout(8000)});
  assert.equal(login.status,200);assert.ok((await login.text()).includes('Enter the realm'));
  if(gabe){
   const cookie=login.headers.getSetCookie().map(value=>value.split(';',1)[0]).find(value=>/^kr_session=[a-f0-9]{64}$/.test(value));
   assert.ok(cookie,'The anonymous health session was not established.');
   const reset=await fetch(settings.origin+'/password-reset',{headers:{cookie},redirect:'error',signal:AbortSignal.timeout(8000)});
   assert.equal(reset.status,200);assert.match(await reset.text(),/password-reset\.js/);
  }
  await writeFile(out+'/post-deploy.json',JSON.stringify({passed:true,sha:settings.sha,deploymentId,health:'ready',
   ...(application?{applicationOnly:true,...(gabe?{freshBackupArtifactId:logical.backupArtifactId}:application.point?{logicalRecoveryPointReceiptArtifactId:application.point.receiptArtifactId}:{snapshotId:checkedPoint.snapshot.id}),recoveryAuthenticationArtifactId:application.receiptArtifactId}:{privateStatus:post.report}),
   ...(routine?{applicationProfile:application.profile,baselineDeploymentId:application.baselineDeploymentId,change,
    compatibilityDigest:application.compatibilityDigest,reviewCommentId:application.reviewCommentId,rollbackImageArtifactId:rollback.artifactId,
    deploymentStartedAt:new Date(deploymentStarted).toISOString(),verifiedAfterMs:Date.now()-deploymentStarted}:{}),anonymousLogin:200,
   ...(image?{artifactKind:'oci-image-v1',registrySetup,imageReference:image.candidate.reference,imageManifestDigest:image.candidate.manifestDigest,imageConfigDigest:image.candidate.configDigest,imageCandidateArtifactId:image.artifactId,imageCandidateArtifactDigest:image.artifactDigest}:{})},null,2));
  console.log('Exact-release health, signed pre-deploy guard, saved realm and login verified. No provisioning ran.');
 }finally{store?.close();}
}
main().catch(error=>{
 console.error((failureCategories.get(error)??'RELEASE_SAFETY')+': FAIL');
 console.error('Release safety check failed. Production promotion stopped; provider output and credentials are not logged.');
 process.exitCode=1;
});
