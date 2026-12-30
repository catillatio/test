import assert from 'node:assert/strict';
import {createPublicKey,verify} from 'node:crypto';
import {digest,uuid,httpsOrigin,privateDatabase} from './protocol.mjs';
import {checkImageIdentity,imageDigest,imageRepository} from './image-policy.mjs';

export const codeRollbackProtocol='kingdom-code-rollback-proof-v1';
export const bootstrapRollbackProtocol='kingdom-code-bootstrap-rollback-proof-v1';
export const rollbackSourceSha='d5e33acd299b1b166b2f1951a148aa14028e8ce6';
export const rollbackImageReference=imageRepository+'@sha256:076ea46818565589116bbf885ecd202e7d4eaf610fd139c5da061453a12be72f';
export const rollbackCandidateDigest='a5132317e8193672943a80f4a23ad7a6e21791fa118e83efb0f3e9ef7365572c';
const rollbackTargets=new Map([
 [rollbackSourceSha,Object.freeze({sourceSha:rollbackSourceSha,imageReference:rollbackImageReference,candidateDigest:rollbackCandidateDigest,
  prepareRunId:'48003347344',imageArtifactId:'16141234764',artifactZipDigest:'sha256:6b390b4fe034d9379e113a0d1b8eef731bbd18f8e2ec3c5210d220c0269a5e89'})],
 ['07fa12a1eff5fba5888756f8eedec66c90c1c505',Object.freeze({
  sourceSha:'07fa12a1eff5fba5888756f8eedec66c90c1c505',
  imageReference:imageRepository+'@sha256:bb4321411313fa0e5ae34c41fce0c03b938141123b5753228511236bcaa584a8',
  candidateDigest:'8b98d83dce47e84d50433d22034cee040debfbdb0f2a2b0fe9ff717599c6be18',
  prepareRunId:'52462622759',imageArtifactId:'18119758274',artifactZipDigest:'sha256:5ceb40547bca96fd3bbc3f4e562dca32c936f7c497c3351b4c2103e17e1b473d'})],
]);
// Used only by the separately approved, exact one-time bridge. Do not add it
// to the historical Gabe allowlist.
export const bootstrapPredecessor=Object.freeze({
 sourceSha:'803840392ee588ca37f03b2199c3c76c52531ee4',
 imageReference:imageRepository+'@sha256:7b485ed97fbadff1e6ce5e69af350508e3df6286f1a5e74c81559bb7f29b897e',
 candidateDigest:'482339477530218d24e8f27e2003ec39fb8d6c5b9fff51471e6a384cbe4dce87',
 prepareRunId:'52473872071',imageArtifactId:'18125540325',
 artifactZipDigest:'sha256:7e0119fc41944f53f0a9c74027707dd90c99eae49aac83668e057ec3515246f1',
 deploymentId:'0d5d64e0-068e-4018-9068-5454bc6ba4b9',
});
const admissionMs=10*60_000;
const maxBackupAgeMs=60*60_000;
const minRetentionMs=72*60*60_000;
const exactKeys=(value,expected)=>assert.deepEqual(Object.keys(value??{}).sort(),expected.slice().sort());

export function qualifiedRollbackTarget(sourceSha){
 const target=rollbackTargets.get(sourceSha);
 assert.ok(target,'The rollback source was not qualified.');
 return target;
}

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
 assert.equal(proof.protocol,proof.sourceSha===bootstrapPredecessor.sourceSha?bootstrapRollbackProtocol:codeRollbackProtocol);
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
 const target=proof.sourceSha===bootstrapPredecessor.sourceSha?bootstrapPredecessor:qualifiedRollbackTarget(proof.sourceSha);
 assert.notEqual(proof.fromImageReference,target.imageReference);
 assert.equal(proof.sourceSha,env.KINGDOM_RELEASE_SHA);
 assert.equal(proof.imageReference,target.imageReference);assert.equal(proof.imageReference,env.KINGDOM_RELEASE_IMAGE_REFERENCE);
 assert.equal(target.imageReference.slice(imageRepository.length+1),env.KINGDOM_RELEASE_IMAGE_DIGEST);
 assert.match(guardDigest??'',digest);assert.equal(proof.guardDigest,guardDigest);
 assert.equal(candidateDigest,target.candidateDigest);assert.equal(proof.candidateDigest,candidateDigest);
 checkImageIdentity(imageIdentity,target.sourceSha,candidateDigest);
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
