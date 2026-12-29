import assert from 'node:assert/strict';
import {createHash,createPrivateKey,createPublicKey} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {readApplicationBackup,readApplicationRecovery,readProtectedLogical} from './application-authority.mjs';
import {applicationAdmissionMs,applicationProofProtocol,checkApplicationProof,compatibleApplicationProfile,gabeRecoveryProfile,
 imageRollbackPin,recoveryAgeFor,snapshotAgeFor,snapshotMaxAgeMs,snapshotMinRemainingMs} from './application-policy.mjs';
import {releaseInputs} from './guard.mjs';
import {authenticateImage,readImageArtifact} from './image.mjs';
import {deployImage,inspectImageTargetState,verifyImageDeployment} from './image-deploy.mjs';
import {canonical,checkImageApproval} from './image-policy.mjs';
import {readSignedProof,signProof} from './proof.mjs';
import {sha,uuid} from './protocol.mjs';
import {currentProtectedHead} from './rehearsal.mjs';
import {railwayClient} from './registrar-config.mjs';
import {prepareRollbackCommand} from './rollback-command.mjs';
import {codeRollbackProtocol,qualifiedRollbackTarget} from './rollback-proof.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const receiptRunId='52359704389',receiptArtifactId='18076504401';

export function rollbackInputs(env){
 assert.equal(env.GITHUB_REPOSITORY,'catillatio/test');
 assert.equal(env.GITHUB_REF,'refs/heads/release/production');
 assert.equal(env.GITHUB_EVENT_NAME,'workflow_dispatch');assert.equal(env.GITHUB_RUN_ATTEMPT,'1');
 assert.equal(env.KINGDOM_IMAGE_OPERATION,'image-code-rollback');
 assert.equal(env.KINGDOM_IMAGE_PROMOTE,'false');assert.equal(env.KINGDOM_IMAGE_EXCLUSIVE_WINDOW,'true');
 const owner=env.KINGDOM_RELEASE_OWNER?.toLowerCase();
 assert.match(owner??'',/^[a-z0-9-]{1,39}$/);
 assert.equal(env.GITHUB_ACTOR?.toLowerCase(),owner);assert.equal(env.GITHUB_TRIGGERING_ACTOR?.toLowerCase(),owner);
 for(const key of ['KINGDOM_IMAGE_INSTALL_REGISTRY_CREDENTIALS','KINGDOM_RECORD_REHEARSAL','REGISTRAR_CONFIG_EXCLUSIVE_WINDOW'])
  assert.ok([undefined,'','false'].includes(env[key]));
 for(const key of ['KINGDOM_IMAGE_RUN_ID','KINGDOM_IMAGE_ARTIFACT_ID','KINGDOM_IMAGE_MANIFEST_DIGEST','KINGDOM_REHEARSAL',
  'KINGDOM_EXPECTED_RECIPIENT','KINGDOM_APPLICATION_ONLY','REGISTRAR_CONFIG_PATCH_ID','REGISTRAR_CONFIG_APPROVAL_TOKEN'])assert.ok(!env[key]);
 const from=env.KINGDOM_ROLLBACK_FROM;
 assert.equal(typeof from,'string');assert.ok(from.length<=2048);
 if(uuid.test(from))return from;
 const input=JSON.parse(from);
 assert.deepEqual(Object.keys(input??{}).sort(),['deploymentId','receiptArtifactId','receiptRunId','snapshotId','volumeId','volumeInstanceId']);
 for(const field of ['deploymentId','snapshotId','volumeId','volumeInstanceId'])assert.match(input[field]??'',uuid);
 for(const field of ['receiptArtifactId','receiptRunId']){
  assert.match(input[field]??'',/^[1-9][0-9]{0,15}$/);
  assert.ok(Number.isSafeInteger(Number(input[field])));
 }
 assert.notEqual(input.receiptRunId,env.GITHUB_RUN_ID);
 return input;
}

export function readRollbackOrigin(baseline,input,settings,env){
 const scheduled=typeof input!=='string',fromDeploymentId=scheduled?input.deploymentId:input;
 const [active]=JSON.parse(baseline.baseline).activeDeployments;
 assert.equal(active.id,fromDeploymentId);
 const variables=baseline.releaseVariables;
 const value=name=>variables[name]?.value;
 const activeSha=value('KINGDOM_RELEASE_SHA');assert.match(activeSha??'',sha);
 if(!scheduled)assert.equal(activeSha,env.GITHUB_SHA);
 assert.equal(value('KINGDOM_RELEASE_ARTIFACT_KIND'),'oci-image-v1');
 assert.equal(value('KINGDOM_RESTORE_TEST_DATABASE'),'');
 assert.equal(value('KINGDOM_RELEASE_IMAGE_REFERENCE'),baseline.source.image);
 assert.equal(value('KINGDOM_RELEASE_IMAGE_DIGEST'),baseline.source.image.split('@')[1]);
 const previous=readSignedProof(value('KINGDOM_RELEASE_BACKUP_PROOF'),env.KINGDOM_RELEASE_VERIFY_KEY);
 assert.equal(previous.protocol,applicationProofProtocol);assert.equal(previous.sha,activeSha);
 assert.equal(previous.repository,'catillatio/test');assert.equal(previous.branch,'release/production');
 assert.equal(previous.approvalEnvironment,'production');
 for(const key of ['projectId','environmentId','gameServiceId','sourceHost','sourceDatabase','origin'])assert.equal(previous[key],settings[key]);
 checkImageApproval(previous.image,{sourceSha:previous.sha,candidate:previous.candidateDigest,reference:baseline.source.image,
  digest:value('KINGDOM_RELEASE_IMAGE_DIGEST'),identity:previous.image.candidate.identity});
 // Inspect historical evidence at its original signed issue time. It never
 // authorizes a new rollout. The new separately approved proof does that.
 const app=checkApplicationProof(previous,{KINGDOM_RELEASE_IMAGE_REFERENCE:baseline.source.image,
  KINGDOM_BACKUP_RECIPIENT:env.KINGDOM_BACKUP_RECIPIENT,RAILWAY_DEPLOYMENT_ID:fromDeploymentId},Date.parse(previous.issuedAt));
 if(scheduled){
  assert.equal(app.profile,compatibleApplicationProfile);
  assert.equal(app.direction,'forward','Only a forward compatible release has a qualified predecessor.');
  assert.notEqual(app.baselineDeploymentId,fromDeploymentId);
  const {prepareRunId,artifactId:imageArtifactId,artifactDigest:artifactZipDigest,candidateDigest}=app.rollback;
  return {app,currentImage:previous.image,fromDeploymentId,target:{sourceSha:app.baselineSha,imageReference:app.baselineImage,
   prepareRunId,imageArtifactId,artifactZipDigest,candidateDigest}};
 }
 assert.equal(app.profile,gabeRecoveryProfile);
 const target=qualifiedRollbackTarget(app.baselineSha);
 assert.equal(app.baselineImage,target.imageReference);assert.equal(app.recovery.authenticationArtifactId,receiptArtifactId);
 return {app,target};
}

export function compatibleRollbackApplication({app,currentImage,fromDeploymentId},snapshot,receipt,receiptArtifactId){
 const recovery=receipt.recovery;
 for(const key of ['sourceState','sourceClusterDigest'])assert.equal(recovery[key],app.recovery[key],'The rollback recovery epoch changed.');
 assert.equal(receipt.authentication.recipient,app.recovery.recipient,'The rollback recovery recipient changed.');
 return {profile:compatibleApplicationProfile,direction:'rollback',
  baselineSha:currentImage.candidate.sha,baselineImage:currentImage.candidate.reference,baselineDeploymentId:fromDeploymentId,
  schemaDigest:app.schemaDigest,snapshot,change:app.change,compatibilityDigest:app.compatibilityDigest,rollback:imageRollbackPin(currentImage),
  recovery:{archiveId:receipt.artifactId,archiveZipSha256:receipt.authentication.artifactZipSha256,authenticationArtifactId:receiptArtifactId,
   recipient:receipt.authentication.recipient,createdAt:new Date(recovery.createdAt).toISOString(),sourceState:recovery.sourceState,
   sourceClusterDigest:recovery.sourceClusterDigest,preservationSha256:recovery.preservationSha256}};
}

async function runRollback(env){
 const input=rollbackInputs(env),scheduled=typeof input!=='string';
 const release=releaseInputs(env);
 const baselineSettings={...release,registrySetup:'preconfigured'};
 assert.equal(release.gameTransport,'oci-image-v1');assert.equal(env.KINGDOM_GAME_IMAGE_REGISTRY_READY,'true');
 assert.ok(env.RAILWAY_TOKEN&&!env.RAILWAY_API_TOKEN);
 const api=railwayClient(env.RAILWAY_TOKEN);
 const baseline=await inspectImageTargetState(baselineSettings,{api});
 const origin=readRollbackOrigin(baseline,input,release,env),{target}=origin;
 if(scheduled){
  const active=await verifyImageDeployment(origin.fromDeploymentId,baseline.target,baseline.source.image,{api});
  assert.equal(active.status,'SUCCESS');
 }
 const settings={...baselineSettings,sha:target.sourceSha};
 const artifactEnv={...env,GITHUB_SHA:target.sourceSha,KINGDOM_IMAGE_RUN_ID:target.prepareRunId,KINGDOM_IMAGE_ARTIFACT_ID:target.imageArtifactId,
  KINGDOM_IMAGE_MANIFEST_DIGEST:target.imageReference.split('@')[1]};
 const verification={expectedCandidate:target.candidateDigest};
 const approval=await readImageArtifact(artifactEnv,verification);
 assert.equal(approval.artifactDigest,target.artifactZipDigest);
 await authenticateImage(approval,artifactEnv,verification);
 const {payload,verifyEvidence,rollbackCommand}=scheduled?await scheduledRollback(origin,input,settings,approval,env,api):
  await gabeRollback(origin.app,input,baseline.source.image,settings,target,env);
 const expires=Date.parse(payload.expiresAt);
 const key=createPrivateKey(env.KINGDOM_RELEASE_SIGNING_KEY);
 assert.equal(key.asymmetricKeyType,'ed25519');
 assert.deepEqual(createPublicKey(key).export({type:'spki',format:'der'}),createPublicKey(env.KINGDOM_RELEASE_VERIFY_KEY).export({type:'spki',format:'der'}));
 const values={KINGDOM_AUTOMATED_RELEASES:'1',KINGDOM_RELEASE_SHA:target.sourceSha,KINGDOM_RESTORE_TEST_DATABASE:'',
  KINGDOM_RELEASE_BACKUP_PROOF:signProof(payload,key),KINGDOM_RELEASE_ARTIFACT_KIND:'oci-image-v1',
  KINGDOM_RELEASE_IMAGE_REFERENCE:target.imageReference,KINGDOM_RELEASE_IMAGE_DIGEST:approval.candidate.manifestDigest};
 const id=await deployImage({...settings,imageTargetDigest:hash(baseline.baseline),rollbackSourceDigest:hash(canonical(baseline.source)),
  rehearsalAdmissionDeadline:expires},approval,values,{api,rollbackCommand,verifyBeforeMutation:verifyEvidence,verifyProtectedHead:verifyEvidence,
  log:code=>console.log('CODE_ROLLBACK: '+code)});
 const deadline=Date.now()+6*60_000;
 while(Date.now()<deadline){
  const deployment=await verifyImageDeployment(id,baseline.target,target.imageReference,{api});
  if(deployment.status==='SUCCESS'){
   try{
    const options={redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8000)};
    const response=await fetch(settings.origin+'/healthz',options);
    const health=await response.json();
    if(response.ok&&health.status==='ready'&&health.commit===target.sourceSha){
     if(scheduled){
      const login=await fetch(settings.origin+'/login',options);
      await login.body?.cancel();
      assert.equal(login.status,200);
     }
     console.log('CODE_ROLLBACK: READY '+id);return;
    }
   }catch{/* Keep polling exact-image health through transient gateway responses. */}
  }
  await delay(5000);
 }
 throw new Error('Rollback did not become ready in its health window.');
}

async function scheduledRollback(origin,input,settings,approval,env,api){
 const recoveryInput={...input,profile:compatibleApplicationProfile};
 const readEvidence=async()=>{
  await currentProtectedHead(env);
  const [snapshot,receipt]=await Promise.all([readApplicationBackup(recoveryInput,settings,env,{api}),
   readApplicationRecovery(recoveryInput,settings,env)]);
  return compatibleRollbackApplication(origin,snapshot,receipt,input.receiptArtifactId);
 };
 const application=await readEvidence();
 const issued=Date.now();
 const expires=Math.min(issued+applicationAdmissionMs,Date.parse(application.snapshot.createdAt)+snapshotAgeFor(application.profile),
  Date.parse(application.snapshot.expiresAt)-snapshotMinRemainingMs,Date.parse(application.recovery.createdAt)+recoveryAgeFor(application.profile));
 assert.ok(expires>issued,'The scheduled recovery evidence does not cover rollback.');
 const payload={protocol:applicationProofProtocol,image:approval,repository:'catillatio/test',branch:'release/production',approvalEnvironment:'production',
  sha:origin.target.sourceSha,candidateDigest:approval.candidate.candidateDigest,runId:env.GITHUB_RUN_ID,
  issuedAt:new Date(issued).toISOString(),expiresAt:new Date(expires).toISOString(),
  ...Object.fromEntries(['projectId','environmentId','gameServiceId','origin','sourceHost','sourceDatabase'].map(field=>[field,settings[field]])),application};
 checkApplicationProof(payload,{KINGDOM_RELEASE_IMAGE_REFERENCE:origin.target.imageReference,KINGDOM_BACKUP_RECIPIENT:env.KINGDOM_BACKUP_RECIPIENT},issued);
 return {payload,verifyEvidence:async()=>assert.deepEqual(await readEvidence(),application,'Rollback recovery evidence changed before deployment.')};
}

async function gabeRollback(app,fromDeploymentId,fromImageReference,settings,target,env){
 const logical={runId:app.logical.jobId.split('_')[1],artifactId:app.logical.backupArtifactId,artifactDigest:app.logical.backupArtifactDigest};
 const verifyEvidence=async()=>{
  await currentProtectedHead(env);
  const [archive,receipt]=await Promise.all([readProtectedLogical(logical,env),
   readApplicationRecovery({receiptRunId,receiptArtifactId},settings,env)]);
  assert.equal(new Date(archive.expires_at).toISOString(),app.logical.expiresAt);
  assert.equal(receipt.artifactId,app.recovery.archiveId);
  assert.equal(receipt.authentication.artifactZipSha256,app.recovery.archiveZipSha256);
  for(const key of ['createdAt','sourceClusterDigest','sourceState','preservationSha256'])assert.equal(receipt.recovery[key],app.recovery[key]);
 };
 await verifyEvidence();
 const {command,guardDigest}=await prepareRollbackCommand();
 const issued=Date.now(),expires=Math.min(issued+10*60_000,Date.parse(app.logical.capturedAt)+snapshotMaxAgeMs);
 assert.ok(expires>issued,'The original fresh recovery point exceeded the rollback admission window.');
 const payload={protocol:codeRollbackProtocol,repository:'catillatio/test',branch:'release/production',approvalEnvironment:'production',
  runId:env.GITHUB_RUN_ID,issuedAt:new Date(issued).toISOString(),expiresAt:new Date(expires).toISOString(),
  ...Object.fromEntries(['projectId','environmentId','gameServiceId','origin','sourceHost','sourceDatabase'].map(field=>[field,settings[field]])),
  fromDeploymentId,fromImageReference,sourceSha:target.sourceSha,imageReference:target.imageReference,
  candidateDigest:target.candidateDigest,guardDigest,schemaDigest:app.schemaDigest,sourceState:app.recovery.sourceState,
  recovery:{createdAt:app.logical.capturedAt,expiresAt:app.logical.expiresAt,bindingSha256:hash(canonical({logical:app.logical,recovery:app.recovery}))}};
 return {payload,verifyEvidence,rollbackCommand:command};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  if(process.argv[2]==='validate')rollbackInputs(process.env);
  else{assert.equal(process.argv[2],'execute');await runRollback(process.env);}
 }catch{console.error('CODE_ROLLBACK: FAIL');process.exitCode=1;}
}
