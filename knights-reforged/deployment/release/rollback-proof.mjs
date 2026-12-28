import assert from 'node:assert/strict';
import {createPublicKey,verify} from 'node:crypto';
import {digest,uuid,httpsOrigin,privateDatabase} from './protocol.mjs';
import {checkImageIdentity,imageDigest,imageRepository} from './image-policy.mjs';

export const codeRollbackProtocol='kingdom-code-rollback-proof-v1';
export const rollbackSourceSha='d5e33acd299b1b166b2f1951a148aa14028e8ce6';
export const rollbackImageReference=imageRepository+'@sha256:076ea46818565589116bbf885ecd202e7d4eaf610fd139c5da061453a12be72f';
export const rollbackCandidateDigest='a5132317e8193672943a80f4a23ad7a6e21791fa118e83efb0f3e9ef7365572c';
const admissionMs=10*60_000;
const maxBackupAgeMs=60*60_000;
const minRetentionMs=72*60*60_000;
const exactKeys=(value,expected)=>assert.deepEqual(Object.keys(value??{}).sort(),expected.slice().sort());

function timestamp(value){
 const time=Date.parse(value);
 assert.ok(Number.isFinite(time)&&new Date(time).toISOString()===value);
 return time;
}

export function verifyRollbackProof(encoded,env,{imageIdentity,candidateDigest,guardDigest,now=Date.now()}){
 assert.match(encoded??'',/^[A-Za-z0-9_-]{1,24000}$/);
 const envelope=JSON.parse(Buffer.from(encoded,'base64url').toString('utf8'));
 exactKeys(envelope,['payload','signature']);
 assert.match(envelope.payload??'',/^[A-Za-z0-9_-]{1,20000}$/);
 assert.match(envelope.signature??'',/^[A-Za-z0-9_-]{86}$/);
 assert.ok(env.KINGDOM_RELEASE_VERIFY_KEY?.trimStart().startsWith('-----BEGIN PUBLIC KEY-----'));
 const key=createPublicKey(env.KINGDOM_RELEASE_VERIFY_KEY);
 assert.equal(key.asymmetricKeyType,'ed25519');
 const bytes=Buffer.from(envelope.payload,'base64url');
 assert.ok(verify(null,bytes,key,Buffer.from(envelope.signature,'base64url')),'Invalid rollback authorization signature.');
 const proof=JSON.parse(bytes.toString('utf8'));
 exactKeys(proof,['protocol','repository','branch','approvalEnvironment','runId','issuedAt','expiresAt','projectId','environmentId','gameServiceId',
  'origin','sourceHost','sourceDatabase','fromDeploymentId','fromImageReference','sourceSha','imageReference','candidateDigest','guardDigest','schemaDigest','sourceState','recovery']);
 assert.equal(proof.protocol,codeRollbackProtocol);
 assert.equal(proof.repository,'catillatio/test');assert.equal(proof.branch,'release/production');assert.equal(proof.approvalEnvironment,'production');
 assert.match(proof.runId??'',/^[1-9][0-9]{0,15}$/);
 assert.equal(env.NODE_ENV,'production');assert.notEqual(env.NODE_TLS_REJECT_UNAUTHORIZED,'0');
 assert.equal(env.KINGDOM_RELEASE_WORKER,undefined);assert.equal(env.KINGDOM_AUTOMATED_RELEASES,'1');
 assert.equal(env.KINGDOM_RELEASE_ARTIFACT_KIND,'oci-image-v1');
 assert.ok(!env.KINGDOM_RESTORE_TEST_DATABASE);
 for(const [field,setting]of [['projectId','RAILWAY_PROJECT_ID'],['environmentId','RAILWAY_ENVIRONMENT_ID'],['gameServiceId','RAILWAY_SERVICE_ID']]){
  assert.match(proof[field]??'',uuid);assert.equal(proof[field],env[setting]);
 }
 assert.equal(proof.origin,httpsOrigin(env.APP_ORIGIN));
 const source=privateDatabase(env.DATABASE_URL);
 assert.equal(proof.sourceHost,source.host);assert.equal(proof.sourceDatabase,source.name);
 assert.match(proof.fromDeploymentId??'',uuid);assert.match(env.RAILWAY_DEPLOYMENT_ID??'',uuid);
 assert.notEqual(proof.fromDeploymentId,env.RAILWAY_DEPLOYMENT_ID);
 assert.ok(proof.fromImageReference.startsWith(imageRepository+'@'));
 assert.match(proof.fromImageReference.slice(imageRepository.length+1),imageDigest);
 assert.notEqual(proof.fromImageReference,rollbackImageReference);
 assert.equal(proof.sourceSha,rollbackSourceSha);assert.equal(proof.sourceSha,env.KINGDOM_RELEASE_SHA);
 assert.equal(proof.imageReference,rollbackImageReference);assert.equal(proof.imageReference,env.KINGDOM_RELEASE_IMAGE_REFERENCE);
 assert.equal(rollbackImageReference.slice(imageRepository.length+1),env.KINGDOM_RELEASE_IMAGE_DIGEST);
 assert.match(guardDigest??'',digest);assert.equal(proof.guardDigest,guardDigest);
 assert.equal(candidateDigest,rollbackCandidateDigest);assert.equal(proof.candidateDigest,candidateDigest);
 checkImageIdentity(imageIdentity,rollbackSourceSha,candidateDigest);
 assert.match(proof.schemaDigest??'',digest);assert.match(proof.sourceState??'',digest);
 const issued=timestamp(proof.issuedAt),expires=timestamp(proof.expiresAt);
 assert.ok(issued<=now&&expires>now&&expires<=issued+admissionMs,'Rollback authorization is stale.');
 const {recovery}=proof;
 exactKeys(recovery,['createdAt','expiresAt','bindingSha256']);
 assert.match(recovery.bindingSha256??'',digest);
 const backedUp=timestamp(recovery.createdAt),retainedUntil=timestamp(recovery.expiresAt);
 assert.ok(backedUp<=issued&&expires<=backedUp+maxBackupAgeMs&&retainedUntil>=expires+minRetentionMs,'Current recovery point is stale or lacks retention.');
 return proof;
}
