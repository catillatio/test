import assert from 'node:assert/strict';
import {createHash,createPrivateKey,createPublicKey} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {checkRecoveryPointSelector,readApplicationPoint,readApplicationRecovery,readProtectedLogical} from './application-authority.mjs';
import {applicationBootstrapProfile,applicationProofDeadline,applicationProofProtocol,checkApplicationProof,compatibleApplicationProfile,gabeRecoveryProfile,
 imageRollbackPin,isCompatibleApplication,snapshotMaxAgeMs} from './application-policy.mjs';
import {releaseInputs} from './guard.mjs';
import {authenticateImage,readImageArtifact} from './image.mjs';
import {deployImage,inspectImageTargetState,restoreDefaultPreDeploy,verifyImageDeployment} from './image-deploy.mjs';
import {canonical,checkImageApproval} from './image-policy.mjs';
import {readSignedProof,signProof} from './proof.mjs';
import {sha,uuid} from './protocol.mjs';
import {currentProtectedHead} from './rehearsal.mjs';
import {railwayClient} from './registrar-config.mjs';
import {prepareRollbackCommand} from './rollback-command.mjs';
import {bootstrapPredecessor,bootstrapRollbackProtocol,codeRollbackProtocol,qualifiedRollbackTarget} from './rollback-proof.mjs';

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
 const point=Object.hasOwn(input??{},'point');
 const native=['snapshotId','volumeId','volumeInstanceId'];
 assert.deepEqual(Object.keys(input??{}).sort(),['deploymentId','receiptArtifactId','receiptRunId',...(point?['point']:native)].sort());
 for(const field of ['deploymentId',...(point?[]:native)])assert.match(input[field]??'',uuid);
 if(point)checkRecoveryPointSelector(input.point,env.GITHUB_RUN_ID);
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
  assert.ok(isCompatibleApplication(app.profile));
  assert.equal(app.direction,'forward','Only a forward compatible release has a qualified predecessor.');
  assert.notEqual(app.baselineDeploymentId,fromDeploymentId);
  const {prepareRunId,artifactId:imageArtifactId,artifactDigest:artifactZipDigest,candidateDigest}=app.rollback;
  const target={sourceSha:app.baselineSha,imageReference:app.baselineImage,prepareRunId,imageArtifactId,artifactZipDigest,candidateDigest};
  if(app.profile===applicationBootstrapProfile){
   const {deploymentId,...expected}=bootstrapPredecessor;
   assert.equal(activeSha,env.KINGDOM_RELEASE_BOOTSTRAP_SHA);
   assert.equal(activeSha,env.GITHUB_SHA);
   assert.equal(app.baselineDeploymentId,deploymentId);assert.deepEqual(target,expected);
  }
  return {app,currentImage:previous.image,fromDeploymentId,target};
 }
 assert.equal(app.profile,gabeRecoveryProfile);
 const target=qualifiedRollbackTarget(app.baselineSha);
 assert.equal(app.baselineImage,target.imageReference);assert.equal(app.recovery.authenticationArtifactId,receiptArtifactId);
 return {app,target};
}

export function compatibleRollbackApplication({app,currentImage,fromDeploymentId},point,receipt,receiptArtifactId){
 const recovery=receipt.recovery;
 for(const key of ['sourceState','sourceClusterDigest'])assert.equal(recovery[key],app.recovery[key],'The rollback recovery epoch changed.');
 assert.equal(receipt.authentication.recipient,app.recovery.recipient,'The rollback recovery recipient changed.');
 const evidence=point?.snapshot||point?.logical?point:{snapshot:point};
 return {profile:app.profile??compatibleApplicationProfile,direction:'rollback',
  baselineSha:currentImage.candidate.sha,baselineImage:currentImage.candidate.reference,baselineDeploymentId:fromDeploymentId,
  schemaDigest:app.schemaDigest,...evidence,change:app.change,compatibilityDigest:app.compatibilityDigest,rollback:imageRollbackPin(currentImage),
  ...(app.restoreFloor?{restoreFloor:app.recovery.createdAt}:{}),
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
 const bootstrap=origin.app.profile===applicationBootstrapProfile;
 if(scheduled&&origin.app.profile!==compatibleApplicationProfile)assert.equal(env.KINGDOM_BACKUP_KEY_VERIFIED,'true');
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
  rehearsalAdmissionDeadline:expires},approval,values,{api,rollbackCommand,verifyEveryMutation:bootstrap,verifyBeforeMutation:verifyEvidence,verifyProtectedHead:verifyEvidence,
  log:code=>console.log('CODE_ROLLBACK: '+code)});
 const deadline=Date.now()+6*60_000;
 while(Date.now()<deadline){
  const deployment=await verifyImageDeployment(id,baseline.target,target.imageReference,{api});
  if(deployment.status==='SUCCESS'){
   let healthy=false;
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
     healthy=true;
    }
   }catch{/* Keep polling exact-image health through transient gateway responses. */}
   if(healthy){
    if(bootstrap){
     if(rollbackCommand){
      await currentProtectedHead(env);
      await restoreDefaultPreDeploy(baseline.target,id,target.imageReference,rollbackCommand,{api});
     }
     console.log('CODE_ROLLBACK: BOOTSTRAP_REENTRY_HOLD');
    }
    console.log('CODE_ROLLBACK: READY '+id);return;
   }
  }
  await delay(5000);
 }
 throw new Error('Rollback did not become ready in its health window.');
}

export function bootstrapReverseApplication(origin,point,receipt,receiptArtifactId){
 const {app}=origin;
 assert.equal(app.profile,applicationBootstrapProfile);
 const forward=app.logical?{logical:app.logical}:{snapshot:app.snapshot};
 assert.deepEqual(point,forward,'The one-time reverse point differs from the signed forward point.');
 const recovered=compatibleRollbackApplication(origin,point,receipt,receiptArtifactId);
 assert.deepEqual(recovered.recovery,app.recovery,'The one-time reverse restore differs from the signed forward restore.');
 // This precise unprofiled application shape is accepted by the retained image.
 const {baselineSha,baselineImage,schemaDigest,recovery}=recovered;
 return {baselineSha,baselineImage,schemaDigest,recovery,...point};
}

async function scheduledRollback(origin,input,settings,approval,env,api){
 const bootstrap=origin.app.profile===applicationBootstrapProfile;
 const recoveryInput={...input,profile:origin.app.profile};
 const readEvidence=async()=>{
  await currentProtectedHead(env);
  const [point,receipt]=await Promise.all([readApplicationPoint(recoveryInput,settings,env,{api}),
   readApplicationRecovery(recoveryInput,settings,env)]);
  return bootstrap?bootstrapReverseApplication(origin,point,receipt,input.receiptArtifactId):
   compatibleRollbackApplication(origin,point,receipt,input.receiptArtifactId);
 };
 const application=await readEvidence();
 const issued=Date.now();
 const expires=applicationProofDeadline(issued,bootstrap?{...application,profile:applicationBootstrapProfile}:application);
 assert.ok(expires>issued,'The scheduled recovery evidence does not cover rollback.');
 const verifyEvidence=async()=>assert.deepEqual(await readEvidence(),application,'Rollback recovery evidence changed before deployment.');
 const scope={repository:'catillatio/test',branch:'release/production',approvalEnvironment:'production',
  runId:env.GITHUB_RUN_ID,issuedAt:new Date(issued).toISOString(),expiresAt:new Date(expires).toISOString(),
  ...Object.fromEntries(['projectId','environmentId','gameServiceId','origin','sourceHost','sourceDatabase'].map(key=>[key,settings[key]]))};
 if(bootstrap&&application.logical){
  const {command,guardDigest}=await prepareRollbackCommand();
  const {logical,recovery}=application;
  const payload={protocol:bootstrapRollbackProtocol,...scope,fromDeploymentId:origin.fromDeploymentId,
   fromImageReference:application.baselineImage,sourceSha:origin.target.sourceSha,imageReference:origin.target.imageReference,
   candidateDigest:origin.target.candidateDigest,guardDigest,schemaDigest:application.schemaDigest,sourceState:recovery.sourceState,
   recovery:{createdAt:logical.capturedAt,expiresAt:logical.expiresAt,bindingSha256:hash(canonical({logical,recovery}))}};
  return {payload,verifyEvidence,rollbackCommand:command};
 }
 const legacy=structuredClone(application);
 if(bootstrap)delete legacy.recovery.recipient;
 const payload={protocol:applicationProofProtocol,image:approval,...scope,
  sha:origin.target.sourceSha,candidateDigest:approval.candidate.candidateDigest,application:legacy};
 checkApplicationProof(payload,{KINGDOM_RELEASE_IMAGE_REFERENCE:origin.target.imageReference,KINGDOM_BACKUP_RECIPIENT:env.KINGDOM_BACKUP_RECIPIENT},issued);
 return {payload,verifyEvidence};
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
