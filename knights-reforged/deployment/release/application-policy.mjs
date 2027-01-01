import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {digest,logicalCiphertextLimitBytes,sha,uuid} from './protocol.mjs';
import {imageRepository,imageDigest} from './image-policy.mjs';

export const applicationProofProtocol='kingdom-application-release-proof-v1';
export const snapshotMaxAgeMs=60*60_000;
export const snapshotMinRemainingMs=72*60*60_000;
export const recoveryMaxAgeMs=30*24*60*60_000;
export const applicationAdmissionMs=10*60_000;
export const bootstrapReverseReserveMs=30*60_000;
export const gabeRecoveryProfile='gabe-recovery-v1';
export const compatibleApplicationProfile='compatible-application-v1';
export const riskBasedApplicationProfile='compatible-application-v2';
export const recoveryPointProfile='logical-recovery-point-v1';
export const applicationBootstrapProfile='compatible-bootstrap-v1';
export const isCompatibleApplication=profile=>[compatibleApplicationProfile,riskBasedApplicationProfile,applicationBootstrapProfile].includes(profile);
const routinePointAgeMs=30*60*60_000;
const periodicRestoreAgeMs=35*24*60*60_000;
export const snapshotAgeFor=profile=>profile===compatibleApplicationProfile||profile===riskBasedApplicationProfile?routinePointAgeMs:snapshotMaxAgeMs;
export const recoveryAgeFor=profile=>profile===compatibleApplicationProfile?8*24*60*60_000:
 [riskBasedApplicationProfile,recoveryPointProfile].includes(profile)?periodicRestoreAgeMs:recoveryMaxAgeMs;
export const gabeProductPaths=Object.freeze(['knights-reforged/src','knights-reforged/views','knights-reforged/public',
 'knights-reforged/migrations','knights-reforged/rulesets','knights-reforged/package.json','knights-reforged/package-lock.json','knights-reforged/tsconfig.json']);
// Each reviewed rollback source admits only its exact successor product tree.
const gabeProductByBaseline=new Map([
 ['d5e33acd299b1b166b2f1951a148aa14028e8ce6','2287b997bbe7759d32ff28c5b8de2e23fadbecbd6bb72601fb139bf858503db8'],
 ['07fa12a1eff5fba5888756f8eedec66c90c1c505','fe14b5c3ad579e9dbed749ab37b97f0e94cd18aec818010cecb4a31d9a9750fe'],
]);
const artifactId=/^[1-9][0-9]{0,15}$/;
const ageRecipient=/^age1[a-z0-9]{58}$/;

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

export function checkGabeTree(baselineSha,treeListing){
 const approvedTree=gabeProductByBaseline.get(baselineSha);
 assert.ok(approvedTree,'Unexpected password-recovery rollback source.');
 assert.ok(Buffer.isBuffer(treeListing)&&treeListing.length>0&&treeListing.length<=1024**2);
 assert.equal(createHash('sha256').update(treeListing).digest('hex'),approvedTree,'The isolated password-recovery product changed.');
}

function checkLogicalBackup(logical,recovery,env,issued,expiry,profile){
 assert.deepEqual(Object.keys(logical??{}).sort(),['backupArtifactDigest','backupArtifactId','capturedAt','ciphertextBytes','ciphertextSha256',
  'expiresAt','jobId','plaintextBytes','plaintextSha256','recipient','sourceClusterDigest','sourceState']);
 assert.deepEqual(Object.keys(recovery??{}).sort(),['archiveId','archiveZipSha256','authenticationArtifactId','createdAt','preservationSha256',
  'recipient','sourceClusterDigest','sourceState']);
 assert.match(logical.backupArtifactId??'',artifactId);
 assert.notEqual(logical.backupArtifactId,recovery.archiveId);
 assert.notEqual(logical.backupArtifactId,recovery.authenticationArtifactId);
 assert.match(logical.backupArtifactDigest??'',imageDigest);
 assert.match(logical.jobId??'',/^gh_[1-9][0-9]{0,15}_1_[a-f0-9]{32}$/);
 for(const key of ['ciphertextSha256','plaintextSha256'])assert.match(logical[key]??'',digest);
 for(const key of ['plaintextBytes','ciphertextBytes'])assert.ok(Number.isSafeInteger(logical[key])&&logical[key]>100000);
 assert.ok(logical.ciphertextBytes>logical.plaintextBytes&&logical.ciphertextBytes<=logicalCiphertextLimitBytes);
 assert.match(logical.recipient??'',ageRecipient);
 for(const key of ['recipient','sourceClusterDigest','sourceState'])assert.equal(logical[key],recovery[key],'The backup and verified recovery evidence disagree.');
 if(env.KINGDOM_BACKUP_RECIPIENT!==undefined)assert.equal(logical.recipient,env.KINGDOM_BACKUP_RECIPIENT);
 const taken=timestamp(logical.capturedAt),retainedUntil=timestamp(logical.expiresAt);
 assert.ok(taken<=issued&&expiry<=taken+snapshotAgeFor(profile)&&retainedUntil>=expiry+snapshotMinRemainingMs,'Logical backup is stale or lacks rollback retention.');
 return taken;
}

export function imageRollbackPin(approval){
 return {prepareRunId:approval.candidate.prepareRunId,artifactId:approval.artifactId,
  artifactDigest:approval.artifactDigest,candidateDigest:approval.candidate.candidateDigest};
}

// Separate the original evidence horizons from the short signature lifetime.
export function applicationCoverageDeadline({profile,snapshot,logical,recovery}){
 const point=logical??snapshot;
 return Math.min(Date.parse(logical?.capturedAt??snapshot.createdAt)+snapshotAgeFor(profile),
  Date.parse(recovery.createdAt)+recoveryAgeFor(profile),
  isCompatibleApplication(profile)?Date.parse(point.expiresAt)-snapshotMinRemainingMs:Infinity);
}

export function applicationProofDeadline(issued,application){
 return Math.min(issued+applicationAdmissionMs,applicationCoverageDeadline(application));
}

export function checkApplicationProof(proof,env,now){
 const data=proof.application;
 const gabe=data?.profile===gabeRecoveryProfile;
 const routine=isCompatibleApplication(data?.profile);
 const bootstrap=data?.profile===applicationBootstrapProfile;
 const useLogical=gabe||routine&&data?.profile!==compatibleApplicationProfile&&Object.hasOwn(data,'logical');
 assert.deepEqual(Object.keys(data??{}).sort(),gabe?['baselineImage','baselineSha','logical','profile','recovery','schemaDigest']:
  routine?['baselineDeploymentId','baselineImage','baselineSha','change','compatibilityDigest','direction',useLogical?'logical':'snapshot','profile','recovery','rollback','schemaDigest',
   ...(data.profile===compatibleApplicationProfile?[]:['restoreFloor'])].sort():
  ['baselineImage','baselineSha','recovery','schemaDigest','snapshot']);
 assert.match(data.baselineSha,sha);assert.notEqual(data.baselineSha,proof.sha);
 if(gabe)assert.ok(gabeProductByBaseline.has(data.baselineSha),'Unexpected password-recovery rollback source.');
 assert.ok(data.baselineImage.startsWith(imageRepository+'@'));
 assert.match(data.baselineImage.slice(imageRepository.length+1),imageDigest);
 assert.notEqual(data.baselineImage,env.KINGDOM_RELEASE_IMAGE_REFERENCE);
 assert.match(data.schemaDigest,digest);
 const {snapshot,recovery}=data;
 if(routine){
  assert.match(proof.runId??'',artifactId);
  assert.match(data.baselineDeploymentId??'',uuid);
  if(env.RAILWAY_DEPLOYMENT_ID!==undefined)assert.notEqual(data.baselineDeploymentId,env.RAILWAY_DEPLOYMENT_ID);
  assert.ok((bootstrap?['forward']:['forward','rollback']).includes(data.direction));
  assert.deepEqual(Object.keys(data.change??{}).sort(),['changedFiles','classification','digest']);
  assert.match(data.change.digest??'',digest);
  assert.ok((bootstrap?['bootstrap']:['presentation','compatible']).includes(data.change.classification));
  assert.ok(Number.isSafeInteger(data.change.changedFiles)&&data.change.changedFiles>0);
  assert.match(data.compatibilityDigest??'',digest);
  assert.deepEqual(Object.keys(data.rollback??{}).sort(),['artifactDigest','artifactId','candidateDigest','prepareRunId']);
  for(const key of ['artifactId','prepareRunId'])assert.match(data.rollback[key]??'',artifactId);
  assert.match(data.rollback.artifactDigest??'',imageDigest);assert.match(data.rollback.candidateDigest??'',digest);
  if(!useLogical)assert.deepEqual(Object.keys(snapshot??{}).sort(),['createdAt','expiresAt','id','serviceId','volumeId','volumeInstanceId']);
  assert.deepEqual(Object.keys(recovery??{}).sort(),['archiveId','archiveZipSha256','authenticationArtifactId','createdAt',
   'preservationSha256','recipient','sourceClusterDigest','sourceState']);
  assert.match(recovery.recipient??'',ageRecipient);
  if(env.KINGDOM_BACKUP_RECIPIENT!==undefined)assert.equal(recovery.recipient,env.KINGDOM_BACKUP_RECIPIENT);
 }
 const issued=timestamp(proof.issuedAt),expiry=timestamp(proof.expiresAt);
 assert.ok(issued<=now&&expiry>now&&expiry<=issued+applicationAdmissionMs);
 let taken;
 if(useLogical)taken=checkLogicalBackup(data.logical,recovery,env,issued,expiry,data.profile);
 else{
  for(const name of ['id','volumeId','volumeInstanceId','serviceId'])assert.match(snapshot[name]??'',uuid);
  taken=timestamp(snapshot.createdAt);
  assert.ok(taken<=issued&&expiry<=taken+snapshotAgeFor(data.profile)&&
   timestamp(snapshot.expiresAt)>=(routine?expiry:now)+snapshotMinRemainingMs,'Native snapshot is stale or lacks rollback retention.');
 }
 const restored=timestamp(recovery.createdAt);
 if(routine&&data.profile!==compatibleApplicationProfile)assert.ok(restored>=timestamp(data.restoreFloor),'Independent recovery predates the material recovery boundary.');
 assert.ok(restored<=taken&&expiry<=restored+recoveryAgeFor(data.profile),'Independent recovery evidence is stale.');
 for(const name of ['sourceState','sourceClusterDigest','preservationSha256','archiveZipSha256'])assert.match(recovery[name]??'',digest);
 assert.match(recovery.archiveId??'',artifactId);
 assert.match(recovery.authenticationArtifactId??'',artifactId);
 assert.ok(!proof.rehearsal&&!env.KINGDOM_RESTORE_TEST_DATABASE,'Application-only approval does not select a restore copy.');
 return data;
}
