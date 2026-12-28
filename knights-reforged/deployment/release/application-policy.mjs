import assert from 'node:assert/strict';
import {digest,sha,uuid} from './protocol.mjs';
import {imageRepository,imageDigest} from './image-policy.mjs';

export const applicationProofProtocol='kingdom-application-release-proof-v1';
export const snapshotMaxAgeMs=60*60_000;
export const snapshotMinRemainingMs=72*60*60_000;
export const recoveryMaxAgeMs=30*24*60*60_000;
export const applicationAdmissionMs=10*60_000;

function timestamp(value){
 const ms=Date.parse(value);
 assert.ok(Number.isFinite(ms)&&new Date(ms).toISOString()===value);
 return ms;
}

// The first tier admits changes to existing presentation CSS. Code, metadata,
// runtime config, asset references, security, and anything unfamiliar use the
// existing full release process. The caller compares the exact Git trees.
export function checkApplicationDiff(diff){
 const rows=diff.split('\0');
 assert.equal(rows.pop(),'');
 assert.ok(rows.length>0&&rows.length%2===0);
 for(let i=0;i<rows.length;i+=2){
  assert.equal(rows[i],'M');
  assert.match(rows[i+1],/^knights-reforged\/public\/[a-z0-9-]+\.css$/,'This release requires full review.');
 }
}

export function checkApplicationProof(proof,env,now){
 const data=proof.application;
 assert.deepEqual(Object.keys(data??{}).sort(),['baselineImage','baselineSha','recovery','schemaDigest','snapshot']);
 assert.match(data.baselineSha,sha);assert.notEqual(data.baselineSha,proof.sha);
 assert.ok(data.baselineImage.startsWith(imageRepository+'@'));
 assert.match(data.baselineImage.slice(imageRepository.length+1),imageDigest);
 assert.notEqual(data.baselineImage,env.KINGDOM_RELEASE_IMAGE_REFERENCE);
 assert.match(data.schemaDigest,digest);
 const {snapshot,recovery}=data;
 for(const name of ['id','volumeId','volumeInstanceId','serviceId'])assert.match(snapshot[name]??'',uuid);
 const issued=timestamp(proof.issuedAt),expiry=timestamp(proof.expiresAt);
 const taken=timestamp(snapshot.createdAt),retainedUntil=timestamp(snapshot.expiresAt);
 const restored=timestamp(recovery.createdAt);
 assert.ok(issued<=now&&expiry>now&&expiry<=issued+applicationAdmissionMs);
 assert.ok(taken<=issued&&expiry<=taken+snapshotMaxAgeMs&&retainedUntil>=now+snapshotMinRemainingMs,'Native snapshot is stale or lacks rollback retention.');
 assert.ok(restored<=taken&&expiry<=restored+recoveryMaxAgeMs,'Independent recovery evidence is stale.');
 for(const name of ['sourceState','sourceClusterDigest','preservationSha256','archiveZipSha256'])assert.match(recovery[name]??'',digest);
 assert.match(recovery.archiveId??'',/^[1-9][0-9]{0,15}$/);
 assert.match(recovery.authenticationArtifactId??'',/^[1-9][0-9]{0,15}$/);
 assert.ok(!proof.rehearsal&&!env.KINGDOM_RESTORE_TEST_DATABASE,'Application-only approval does not select a restore copy.');
 return data;
}
