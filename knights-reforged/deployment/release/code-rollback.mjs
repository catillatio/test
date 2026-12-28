import assert from 'node:assert/strict';
import {createHash,createPrivateKey,createPublicKey} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {readApplicationRecovery,readProtectedLogical} from './application-authority.mjs';
import {applicationProofProtocol,checkApplicationProof,gabeRecoveryProfile,snapshotMaxAgeMs} from './application-policy.mjs';
import {releaseInputs} from './guard.mjs';
import {authenticateImage,readImageArtifact} from './image.mjs';
import {deployImage,inspectImageTargetState,verifyImageDeployment} from './image-deploy.mjs';
import {canonical,checkImageApproval} from './image-policy.mjs';
import {readSignedProof,signProof} from './proof.mjs';
import {uuid} from './protocol.mjs';
import {currentProtectedHead} from './rehearsal.mjs';
import {railwayClient} from './registrar-config.mjs';
import {prepareRollbackCommand} from './rollback-command.mjs';
import {codeRollbackProtocol,rollbackCandidateDigest,rollbackImageReference,rollbackSourceSha} from './rollback-proof.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const priorArtifactDigest='sha256:6b390b4fe034d9379e113a0d1b8eef731bbd18f8e2ec3c5210d220c0269a5e89';
const receiptRunId='52359704389',receiptArtifactId='18076504401';

export function rollbackInputs(env){
 assert.equal(env.GITHUB_REPOSITORY,'catillatio/test');
 assert.equal(env.GITHUB_REF,'refs/heads/release/production');
 assert.equal(env.GITHUB_EVENT_NAME,'workflow_dispatch');assert.equal(env.GITHUB_RUN_ATTEMPT,'1');
 assert.equal(env.KINGDOM_IMAGE_OPERATION,'image-code-rollback');
 assert.equal(env.KINGDOM_IMAGE_PROMOTE,'false');assert.equal(env.KINGDOM_IMAGE_EXCLUSIVE_WINDOW,'true');
 assert.match(env.KINGDOM_ROLLBACK_FROM??'',uuid);
 const owner=env.KINGDOM_RELEASE_OWNER?.toLowerCase();
 assert.match(owner??'',/^[a-z0-9-]{1,39}$/);
 assert.equal(env.GITHUB_ACTOR?.toLowerCase(),owner);assert.equal(env.GITHUB_TRIGGERING_ACTOR?.toLowerCase(),owner);
 for(const key of ['KINGDOM_IMAGE_INSTALL_REGISTRY_CREDENTIALS','KINGDOM_RECORD_REHEARSAL','REGISTRAR_CONFIG_EXCLUSIVE_WINDOW'])
  assert.ok([undefined,'','false'].includes(env[key]));
 for(const key of ['KINGDOM_IMAGE_RUN_ID','KINGDOM_IMAGE_ARTIFACT_ID','KINGDOM_IMAGE_MANIFEST_DIGEST','KINGDOM_REHEARSAL',
  'KINGDOM_EXPECTED_RECIPIENT','KINGDOM_APPLICATION_ONLY','REGISTRAR_CONFIG_PATCH_ID','REGISTRAR_CONFIG_APPROVAL_TOKEN'])assert.ok(!env[key]);
 return env.KINGDOM_ROLLBACK_FROM;
}

export function readRollbackOrigin(baseline,fromDeploymentId,settings,env){
 const [active]=JSON.parse(baseline.baseline).activeDeployments;
 assert.equal(active.id,fromDeploymentId);
 const variables=baseline.releaseVariables;
 const value=name=>variables[name]?.value;
 assert.equal(value('KINGDOM_RELEASE_SHA'),env.GITHUB_SHA);
 assert.equal(value('KINGDOM_RELEASE_ARTIFACT_KIND'),'oci-image-v1');
 assert.equal(value('KINGDOM_RESTORE_TEST_DATABASE'),'');
 assert.equal(value('KINGDOM_RELEASE_IMAGE_REFERENCE'),baseline.source.image);
 assert.equal(value('KINGDOM_RELEASE_IMAGE_DIGEST'),baseline.source.image.split('@')[1]);
 const previous=readSignedProof(value('KINGDOM_RELEASE_BACKUP_PROOF'),env.KINGDOM_RELEASE_VERIFY_KEY);
 assert.equal(previous.protocol,applicationProofProtocol);assert.equal(previous.sha,env.GITHUB_SHA);
 assert.equal(previous.repository,'catillatio/test');assert.equal(previous.branch,'release/production');
 assert.equal(previous.approvalEnvironment,'production');
 for(const key of ['projectId','environmentId','gameServiceId','sourceHost','sourceDatabase','origin'])assert.equal(previous[key],settings[key]);
 checkImageApproval(previous.image,{sourceSha:previous.sha,candidate:previous.candidateDigest,reference:baseline.source.image,
  digest:value('KINGDOM_RELEASE_IMAGE_DIGEST'),identity:previous.image.candidate.identity});
 // Inspect historical evidence at its original signed issue time. It never
 // authorizes a new rollout. The new separately approved proof does that.
 const app=checkApplicationProof(previous,{KINGDOM_RELEASE_IMAGE_REFERENCE:baseline.source.image,
  KINGDOM_BACKUP_RECIPIENT:env.KINGDOM_BACKUP_RECIPIENT},Date.parse(previous.issuedAt));
 assert.equal(app.profile,gabeRecoveryProfile);assert.equal(app.baselineSha,rollbackSourceSha);
 assert.equal(app.baselineImage,rollbackImageReference);assert.equal(app.recovery.authenticationArtifactId,receiptArtifactId);
 return app;
}

async function runRollback(env){
 const fromDeploymentId=rollbackInputs(env);
 const settings={...releaseInputs(env),sha:rollbackSourceSha,registrySetup:'preconfigured'};
 assert.equal(settings.gameTransport,'oci-image-v1');assert.equal(env.KINGDOM_GAME_IMAGE_REGISTRY_READY,'true');
 assert.ok(env.RAILWAY_TOKEN&&!env.RAILWAY_API_TOKEN);
 const api=railwayClient(env.RAILWAY_TOKEN);
 const baseline=await inspectImageTargetState(settings,{api});
 const app=readRollbackOrigin(baseline,fromDeploymentId,settings,env);
 const artifactEnv={...env,GITHUB_SHA:rollbackSourceSha,KINGDOM_IMAGE_RUN_ID:'48003347344',KINGDOM_IMAGE_ARTIFACT_ID:'16141234764',
  KINGDOM_IMAGE_MANIFEST_DIGEST:rollbackImageReference.split('@')[1]};
 const verification={expectedCandidate:rollbackCandidateDigest};
 const approval=await readImageArtifact(artifactEnv,verification);
 assert.equal(approval.artifactDigest,priorArtifactDigest);
 await authenticateImage(approval,artifactEnv,verification);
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
 const key=createPrivateKey(env.KINGDOM_RELEASE_SIGNING_KEY);
 assert.equal(key.asymmetricKeyType,'ed25519');
 assert.deepEqual(createPublicKey(key).export({type:'spki',format:'der'}),createPublicKey(env.KINGDOM_RELEASE_VERIFY_KEY).export({type:'spki',format:'der'}));
 const payload={protocol:codeRollbackProtocol,repository:'catillatio/test',branch:'release/production',approvalEnvironment:'production',
  runId:env.GITHUB_RUN_ID,issuedAt:new Date(issued).toISOString(),expiresAt:new Date(expires).toISOString(),
  ...Object.fromEntries(['projectId','environmentId','gameServiceId','origin','sourceHost','sourceDatabase'].map(field=>[field,settings[field]])),
  fromDeploymentId,fromImageReference:baseline.source.image,sourceSha:rollbackSourceSha,imageReference:rollbackImageReference,
  candidateDigest:rollbackCandidateDigest,guardDigest,schemaDigest:app.schemaDigest,sourceState:app.recovery.sourceState,
  recovery:{createdAt:app.logical.capturedAt,expiresAt:app.logical.expiresAt,bindingSha256:hash(canonical({logical:app.logical,recovery:app.recovery}))}};
 const values={KINGDOM_AUTOMATED_RELEASES:'1',KINGDOM_RELEASE_SHA:rollbackSourceSha,KINGDOM_RESTORE_TEST_DATABASE:'',
  KINGDOM_RELEASE_BACKUP_PROOF:signProof(payload,key),KINGDOM_RELEASE_ARTIFACT_KIND:'oci-image-v1',
  KINGDOM_RELEASE_IMAGE_REFERENCE:rollbackImageReference,KINGDOM_RELEASE_IMAGE_DIGEST:approval.candidate.manifestDigest};
 const id=await deployImage({...settings,imageTargetDigest:hash(baseline.baseline),rollbackSourceDigest:hash(canonical(baseline.source)),
  rehearsalAdmissionDeadline:expires},approval,values,{api,rollbackCommand:command,verifyBeforeMutation:verifyEvidence,verifyProtectedHead:verifyEvidence,
  log:code=>console.log('CODE_ROLLBACK: '+code)});
 const deadline=Date.now()+6*60_000;
 while(Date.now()<deadline){
  const deployment=await verifyImageDeployment(id,baseline.target,rollbackImageReference,{api});
  if(deployment.status==='SUCCESS'){
   try{
    const response=await fetch(settings.origin+'/healthz',{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8000)});
    const health=await response.json();
    if(response.ok&&health.status==='ready'&&health.commit===rollbackSourceSha){console.log('CODE_ROLLBACK: READY '+id);return;}
   }catch{/* Keep polling exact-image health through transient gateway responses. */}
  }
  await delay(5000);
 }
 throw new Error('Rollback did not become ready in its health window.');
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{
  if(process.argv[2]==='validate')rollbackInputs(process.env);
  else{assert.equal(process.argv[2],'execute');await runRollback(process.env);}
 }catch{console.error('CODE_ROLLBACK: FAIL');process.exitCode=1;}
}
