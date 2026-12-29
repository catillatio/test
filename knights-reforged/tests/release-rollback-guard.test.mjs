import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {test} from 'node:test';
import {gunzipSync} from 'node:zlib';
import {applicationProofProtocol,compatibleApplicationProfile,imageRollbackPin} from '../deployment/release/application-policy.mjs';
import {definitionDigest,imagePolicy,imageRepository} from '../deployment/release/image-policy.mjs';
import {verifyProof} from '../deployment/release/proof.mjs';
import {prepareRollbackCommand} from '../deployment/release/rollback-command.mjs';
import {assertNoActiveRecovery,rollbackReadOnlyDatabase} from '../deployment/release/rollback-guard.mjs';
import {codeRollbackProtocol,qualifiedRollbackTarget,rollbackCandidateDigest,rollbackImageReference,rollbackSourceSha,verifyRollbackProof} from '../deployment/release/rollback-proof.mjs';
import {compatibleRollbackApplication,readRollbackOrigin,rollbackInputs} from '../deployment/release/code-rollback.mjs';
import {approval} from './fixtures/release-image.mjs';

const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const now=Date.parse('2026-12-30T10:00:00Z');
const date=(offset=0)=>new Date(now+offset).toISOString();
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const fingerprint='a'.repeat(64),scope='realm.example',host='postgres.railway.internal';
const imageIdentity={policy:imagePolicy,repository:'catillatio/test',sha:rollbackSourceSha,candidateDigest:rollbackCandidateDigest,platform:'linux/amd64'};
const runtime={imageIdentity,candidateDigest:rollbackCandidateDigest,guardDigest:fingerprint,now};
const env={NODE_ENV:'production',KINGDOM_RELEASE_VERIFY_KEY:publicKey.export({type:'spki',format:'pem'}),
 KINGDOM_AUTOMATED_RELEASES:'1',KINGDOM_RELEASE_ARTIFACT_KIND:'oci-image-v1',KINGDOM_RELEASE_SHA:rollbackSourceSha,
 KINGDOM_RELEASE_IMAGE_REFERENCE:rollbackImageReference,KINGDOM_RELEASE_IMAGE_DIGEST:rollbackImageReference.split('@')[1],
 RAILWAY_PROJECT_ID:id(1),RAILWAY_ENVIRONMENT_ID:id(2),RAILWAY_SERVICE_ID:id(3),RAILWAY_DEPLOYMENT_ID:id(4),
 APP_ORIGIN:`https://${scope}`,DATABASE_URL:`postgresql://test:placeholder@${host}/railway`};
const proof={protocol:codeRollbackProtocol,repository:'catillatio/test',branch:'release/production',approvalEnvironment:'production',runId:'501',
 issuedAt:date(-60_000),expiresAt:date(5*60_000),projectId:id(1),environmentId:id(2),gameServiceId:id(3),
 origin:`https://${scope}`,sourceHost:host,sourceDatabase:'railway',fromDeploymentId:id(5),fromImageReference:imageRepository+'@sha256:'+'b'.repeat(64),
 sourceSha:rollbackSourceSha,imageReference:rollbackImageReference,candidateDigest:rollbackCandidateDigest,
 guardDigest:fingerprint,schemaDigest:'c'.repeat(64),sourceState:'d'.repeat(64),
 recovery:{createdAt:date(-25*60_000),expiresAt:date(4*86400_000),bindingSha256:'e'.repeat(64)}};

test('code rollback dispatch requires a new owner request with an exclusive exact deployment',()=>{
 const input={GITHUB_REPOSITORY:'catillatio/test',GITHUB_REF:'refs/heads/release/production',GITHUB_EVENT_NAME:'workflow_dispatch',
  GITHUB_RUN_ATTEMPT:'1',GITHUB_ACTOR:'owner',GITHUB_TRIGGERING_ACTOR:'owner',KINGDOM_RELEASE_OWNER:'owner',
  KINGDOM_IMAGE_OPERATION:'image-code-rollback',KINGDOM_IMAGE_PROMOTE:'false',KINGDOM_IMAGE_EXCLUSIVE_WINDOW:'true',KINGDOM_ROLLBACK_FROM:id(5)};
 assert.equal(rollbackInputs(input),id(5));
 for(const change of [{GITHUB_RUN_ATTEMPT:'2'},{GITHUB_TRIGGERING_ACTOR:'other'},{KINGDOM_ROLLBACK_FROM:'latest'},
  {KINGDOM_IMAGE_PROMOTE:'true'},{KINGDOM_IMAGE_EXCLUSIVE_WINDOW:'false'},{KINGDOM_IMAGE_RUN_ID:'500'},
  {KINGDOM_APPLICATION_ONLY:'{}'},{KINGDOM_REHEARSAL:'{}'}])assert.throws(()=>rollbackInputs({...input,...change}));
 const scheduled={deploymentId:id(5),snapshotId:id(7),volumeId:id(8),volumeInstanceId:id(9),receiptRunId:'505',receiptArtifactId:'506'};
 assert.deepEqual(rollbackInputs({...input,KINGDOM_ROLLBACK_FROM:JSON.stringify(scheduled)}),scheduled);
 for(const change of [{snapshotId:'latest'},{receiptArtifactId:506},{receiptRunId:'501'},{target:id(6)}]){
  assert.throws(()=>rollbackInputs({...input,GITHUB_RUN_ID:'501',KINGDOM_ROLLBACK_FROM:JSON.stringify({...scheduled,...change})}));
 }
});

function signed(value){
 const bytes=Buffer.from(JSON.stringify(value));
 return Buffer.from(JSON.stringify({payload:bytes.toString('base64url'),signature:sign(null,bytes,privateKey).toString('base64url')})).toString('base64url');
}

test('a later protected head can roll back only the signed forward pair with matching scheduled recovery',()=>{
 const image=approval(),before=structuredClone(image),recipient='age1'+'a'.repeat(58);
 before.candidate.sha='f'.repeat(40);before.candidate.identity.sha=before.candidate.sha;
 before.candidate.manifestDigest='sha256:'+'1'.repeat(64);before.candidate.reference=imageRepository+'@'+before.candidate.manifestDigest;
 before.candidate.prepareRunId='201';before.definitionDigest=definitionDigest(before.candidate);before.artifactId='202';
 const snapshot={id:id(7),volumeId:id(8),volumeInstanceId:id(9),serviceId:id(6),createdAt:date(-26*3600_000),expiresAt:date(4*86400_000)};
 const recovery={archiveId:'601',archiveZipSha256:'2'.repeat(64),authenticationArtifactId:'602',recipient,
  createdAt:date(-2*86400_000),sourceState:'3'.repeat(64),sourceClusterDigest:'4'.repeat(64),preservationSha256:'5'.repeat(64)};
 const application={profile:compatibleApplicationProfile,direction:'forward',baselineDeploymentId:id(10),baselineSha:before.candidate.sha,
  baselineImage:before.candidate.reference,schemaDigest:fingerprint,snapshot,recovery,rollback:imageRollbackPin(before),
  change:{classification:'compatible',digest:'6'.repeat(64),changedFiles:2},compatibilityDigest:'7'.repeat(64)};
 const {repository,branch,approvalEnvironment,projectId,environmentId,gameServiceId,sourceHost,sourceDatabase,origin}=proof;
 const forward={protocol:applicationProofProtocol,runId:'650',repository,branch,approvalEnvironment,projectId,environmentId,gameServiceId,sourceHost,sourceDatabase,origin,
  sha:image.candidate.sha,candidateDigest:image.candidate.candidateDigest,issuedAt:date(-60_000),expiresAt:date(60_000),image,application};
 const request={deploymentId:id(5)},settings={projectId,environmentId,gameServiceId,sourceHost,sourceDatabase,origin};
 const rollbackEnv={...env,KINGDOM_BACKUP_RECIPIENT:recipient,GITHUB_SHA:'e'.repeat(40)};
 const running=given=>({baseline:JSON.stringify({activeDeployments:[{id:request.deploymentId}]}),source:{image:image.candidate.reference},
  releaseVariables:Object.fromEntries(Object.entries({KINGDOM_RELEASE_SHA:image.candidate.sha,KINGDOM_RELEASE_ARTIFACT_KIND:'oci-image-v1',
   KINGDOM_RESTORE_TEST_DATABASE:'',KINGDOM_RELEASE_IMAGE_REFERENCE:image.candidate.reference,KINGDOM_RELEASE_IMAGE_DIGEST:image.candidate.manifestDigest,
   KINGDOM_RELEASE_BACKUP_PROOF:signed(given)}).map(([key,value])=>[key,{value}]))});
 const observed=readRollbackOrigin(running(forward),request,settings,rollbackEnv);
 assert.deepEqual(observed.target,{sourceSha:before.candidate.sha,imageReference:before.candidate.reference,prepareRunId:'201',
  imageArtifactId:before.artifactId,artifactZipDigest:before.artifactDigest,candidateDigest:before.candidate.candidateDigest});
 assert.throws(()=>readRollbackOrigin(running(forward),{deploymentId:id(11)},settings,rollbackEnv));
 assert.throws(()=>readRollbackOrigin(running({...forward,application:{...application,direction:'rollback'}}),request,settings,rollbackEnv),/forward/);
 assert.throws(()=>readRollbackOrigin(running(forward),request,{...settings,sourceDatabase:'other'},rollbackEnv));
 const freshSnapshot={...snapshot,id:id(12),createdAt:date(-2*3600_000)};
 const receipt={artifactId:recovery.archiveId,authentication:{artifactZipSha256:recovery.archiveZipSha256,recipient},
  recovery:{...recovery,createdAt:date(-86400_000)}};
 const reverse=compatibleRollbackApplication(observed,freshSnapshot,receipt,'603');
 assert.deepEqual(reverse,{...application,direction:'rollback',baselineDeploymentId:id(5),baselineSha:image.candidate.sha,
  baselineImage:image.candidate.reference,snapshot:freshSnapshot,rollback:imageRollbackPin(image),
  recovery:{...recovery,createdAt:receipt.recovery.createdAt,authenticationArtifactId:'603'}});
 assert.throws(()=>compatibleRollbackApplication(observed,freshSnapshot,{...receipt,recovery:{...receipt.recovery,sourceState:'8'.repeat(64)}},'603'),/epoch/);
 assert.throws(()=>compatibleRollbackApplication(observed,freshSnapshot,{...receipt,authentication:{...receipt.authentication,recipient:'age1'+'b'.repeat(58)}},'603'),/recipient/);
 const issued={...forward,sha:before.candidate.sha,candidateDigest:before.candidate.candidateDigest,image:before,application:reverse};
 const priorEnv={...rollbackEnv,KINGDOM_RELEASE_SHA:issued.sha,KINGDOM_RELEASE_IMAGE_REFERENCE:before.candidate.reference,
  KINGDOM_RELEASE_IMAGE_DIGEST:before.candidate.manifestDigest};
 assert.deepEqual(verifyProof(signed(issued),env.KINGDOM_RELEASE_VERIFY_KEY,priorEnv,issued.candidateDigest,
  {now,imageIdentity:before.candidate.identity}),issued);
 assert.throws(()=>verifyProof(signed(issued),env.KINGDOM_RELEASE_VERIFY_KEY,priorEnv,issued.candidateDigest,
  {now:now+60_000,imageIdentity:before.candidate.identity}));
});

test('only fresh separately signed rollback evidence binds the exact old image, guard and target',()=>{
 const encoded=signed(proof);
 assert.deepEqual(verifyRollbackProof(encoded,env,runtime),proof);
 for(const wrong of [
  {...proof,protocol:'kingdom-release-proof-v3'},
  {...proof,protocol:'kingdom-application-release-proof-v1'},
  {...proof,expiresAt:date(-1)},
  {...proof,expiresAt:date(11*60_000)},
  {...proof,sourceDatabase:'other'},
  {...proof,gameServiceId:id(6)},
  {...proof,fromDeploymentId:id(4)},
  {...proof,imageReference:proof.fromImageReference},
  {...proof,recovery:{...proof.recovery,createdAt:date(-61*60_000)}},
  {...proof,recovery:{...proof.recovery,expiresAt:date(72*60*60_000)}},
 ])assert.throws(()=>verifyRollbackProof(signed(wrong),env,runtime));
 assert.throws(()=>verifyRollbackProof(encoded,env,{...runtime,guardDigest:'f'.repeat(64)}));
 assert.throws(()=>verifyRollbackProof(encoded,env,{...runtime,imageIdentity:{...imageIdentity,candidateDigest:'f'.repeat(64)}}));
 assert.throws(()=>verifyRollbackProof(encoded,{...env,KINGDOM_RESTORE_TEST_DATABASE:'railway_restore_test'},runtime));
 assert.throws(()=>verifyRollbackProof(encoded,{...env,KINGDOM_RELEASE_VERIFY_KEY:generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'pem'})},runtime));
});

test('the 24-hour release rollback binds the exact verified prior Gabe image',()=>{
 const target=qualifiedRollbackTarget('07fa12a1eff5fba5888756f8eedec66c90c1c505');
 assert.equal(target.prepareRunId,'52462622759');
 assert.equal(target.imageArtifactId,'18119758274');
 const updated={...proof,sourceSha:target.sourceSha,imageReference:target.imageReference,candidateDigest:target.candidateDigest};
 const updatedEnv={...env,KINGDOM_RELEASE_SHA:target.sourceSha,KINGDOM_RELEASE_IMAGE_REFERENCE:target.imageReference,
  KINGDOM_RELEASE_IMAGE_DIGEST:target.imageReference.split('@')[1]};
 const updatedRuntime={...runtime,candidateDigest:target.candidateDigest,
  imageIdentity:{...runtime.imageIdentity,sha:target.sourceSha,candidateDigest:target.candidateDigest}};
 assert.deepEqual(verifyRollbackProof(signed(updated),updatedEnv,updatedRuntime),updated);
 assert.throws(()=>verifyRollbackProof(signed({...updated,imageReference:rollbackImageReference}),updatedEnv,updatedRuntime));
 assert.throws(()=>verifyRollbackProof(signed({...updated,sourceSha:'8'.repeat(40)}),updatedEnv,updatedRuntime),/was not qualified/);
});

test('rollback command embeds the exact deterministic guard and only old-image or builtin imports',async()=>{
 const {command,guardDigest}=await prepareRollbackCommand();
 assert.deepEqual(await prepareRollbackCommand(),{command,guardDigest});
 const directCommand=/^node --import=data:text\/javascript,([A-Za-z0-9._~%-]+) --input-type=module -e 0$/.exec(command);
 assert.ok(directCommand);
 assert.ok(Buffer.byteLength(command)<24_000);
 const script=decodeURIComponent(directCommand[1]);
 const payload=/Buffer\.from\("([A-Za-z0-9+/=]+)","base64"\)/.exec(script)?.[1];
 assert.ok(payload);
 const body=gunzipSync(Buffer.from(payload,'base64')).toString('utf8');
 assert.equal(createHash('sha256').update(body).digest('hex'),guardDigest);
 const modules=[body,...[...body.matchAll(/from "data:text\/javascript;base64,([A-Za-z0-9+/=]+)"/g)]
  .map(match=>Buffer.from(match[1],'base64').toString('utf8'))];
 assert.equal(modules.length,4);
 for(const source of modules)for(const match of source.matchAll(/^import .+ from "([^"]+)";/gm)){
  assert.match(match[1],/^(?:file:\/\/\/app\/(?:dist|deployment)\/|node:|data:text\/javascript;base64,)/);
 }
 assert.doesNotMatch(script,/SECRET|DATABASE_URL|https:\/\//);
});

test('old privacy verifier receives only read-only PostgreSQL sessions',async()=>{
 const order=[];
 const sql={async query(statement,values){
  order.push([statement,values]);
  return {rows:statement.startsWith('SELECT current_setting')?[{read_only:'on'}]:[]};
 },release(discard){order.push(['release',discard]);}};
 const db=rollbackReadOnlyDatabase({async connect(){return sql;}});
 await db.query('SELECT $1',[1]);
 assert.deepEqual(order.map(entry=>entry[0]),['SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY',
  "SELECT current_setting('transaction_read_only') AS read_only",'SELECT $1','release']);
 const closed=[];
 const broken=rollbackReadOnlyDatabase({async connect(){return {
  async query(){return {rows:[{read_only:'off'}]};},release(discard){closed.push(discard);},
 };}});
 await assert.rejects(broken.connect());
 assert.deepEqual(closed,[true]);
});

test('code-only rollback refuses outstanding valid owner reset links',async()=>{
 const db=pending=>({async query(statement){
  assert.match(statement,/^SELECT EXISTS\(SELECT 1 FROM public\.sessions/);
  assert.match(statement,/csrf_token LIKE 'password-recovery:%' AND expires_at>clock_timestamp\(\)/);
  return {rows:[{pending}]};
 }});
 await assertNoActiveRecovery(db(false));
 await assert.rejects(assertNoActiveRecovery(db(true)),/outstanding password recovery/);
});
