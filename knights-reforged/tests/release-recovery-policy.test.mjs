import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {test} from 'node:test';
import {gunzipSync,gzipSync} from 'node:zlib';
import {applicationInputs,readProtectedRecoveryPoint,recoveryPointReceipt,restoreEvidenceFloor} from '../deployment/release/application-authority.mjs';
import {applicationBootstrapProfile,applicationProofDeadline,applicationProofProtocol,checkApplicationProof,
 compatibleApplicationProfile,recoveryPointProfile,riskBasedApplicationProfile} from '../deployment/release/application-policy.mjs';
import {readFile} from 'node:fs/promises';
import {logicalArtifactLimitBytes,logicalCiphertextLimitBytes} from '../deployment/release/protocol.mjs';
import {captureCorrection,checkStoragePredecessor,inspectApplicationChange,inspectBootstrapChange} from '../deployment/release/application-change.mjs';
import {bootstrapReverseApplication,rollbackInputs} from '../deployment/release/code-rollback.mjs';
import {imageRepository,imagePolicy} from '../deployment/release/image-policy.mjs';
import {gameRuntimeHash,registryClient,verifyBootstrapRuntime} from '../deployment/release/image.mjs';
import {restoreDefaultPreDeploy} from '../deployment/release/image-deploy.mjs';
import {prepareRollbackCommand} from '../deployment/release/rollback-command.mjs';
import {bootstrapPredecessor,bootstrapRollbackProtocol,codeRollbackProtocol,qualifiedRollbackTarget,verifyRollbackProof} from '../deployment/release/rollback-proof.mjs';
import {signProof} from '../deployment/release/proof.mjs';
import {claimRecoveryControl} from '../deployment/release/store.mjs';

const clock=Date.parse('2026-12-30T12:00:00Z'),hour=3600_000,day=24*hour;
const date=(offset=0)=>new Date(clock+offset).toISOString();
const uuid=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const sha='a'.repeat(40),hex='a'.repeat(64),alternate='b'.repeat(64);
const repository='catillatio/test',branch='release/production';
const recipient='age1'+'a'.repeat(58);
const settings={sha,projectId:uuid(1),environmentId:uuid(2),gameServiceId:uuid(3),
 sourceHost:'db.railway.internal',sourceDatabase:'railway',origin:'https://fixture.invalid'};
const env={GITHUB_REPOSITORY:repository,GITHUB_REF:'refs/heads/'+branch,GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_RUN_ATTEMPT:'1',
 GITHUB_RUN_ID:'901',GITHUB_SHA:sha,GITHUB_ACTOR:'owner',GITHUB_TRIGGERING_ACTOR:'owner',KINGDOM_RELEASE_OWNER:'owner',
 KINGDOM_IMAGE_OPERATION:'image-release',KINGDOM_IMAGE_EXCLUSIVE_WINDOW:'true',KINGDOM_IMAGE_PROMOTE:'true',GH_TOKEN:'offline-only',
 KINGDOM_BACKUP_KEY_VERIFIED:'true',KINGDOM_BACKUP_RECIPIENT:recipient,KINGDOM_RELEASE_IMAGE_REFERENCE:imageRepository+'@sha256:'+alternate};
const logical={backupArtifactId:'903',backupArtifactDigest:'sha256:'+hex,capturedAt:date(-24*hour),expiresAt:date(7*day),
 jobId:'gh_902_1_'+'1'.repeat(32),recipient,sourceClusterDigest:alternate,sourceState:hex,
 plaintextBytes:2875000000,plaintextSha256:hex,ciphertextBytes:2875800000,ciphertextSha256:alternate};
const snapshot={id:uuid(5),volumeId:uuid(6),volumeInstanceId:uuid(7),serviceId:uuid(8),createdAt:logical.capturedAt,expiresAt:logical.expiresAt};
const recovery={archiveId:'904',archiveZipSha256:alternate,authenticationArtifactId:'905',createdAt:date(-30*day),
 recipient,sourceClusterDigest:alternate,sourceState:hex,preservationSha256:alternate};
const selector={runId:'902',receiptArtifactId:'906',receiptArtifactDigest:'sha256:'+alternate};
const baseInput={baselineSha:'b'.repeat(40),baselineImage:imageRepository+'@sha256:'+hex,
 schemaDigest:hex,receiptRunId:'910',receiptArtifactId:recovery.authenticationArtifactId,baselineDeploymentId:uuid(9)};
const reviewed={...baseInput,changeDigest:hex,compatibilityDigest:alternate,reviewCommentId:'911'};
const application={baselineImage:baseInput.baselineImage,baselineSha:baseInput.baselineSha,baselineDeploymentId:baseInput.baselineDeploymentId,
 profile:riskBasedApplicationProfile,direction:'forward',change:{changedFiles:1,digest:hex,classification:'compatible'},
 schemaDigest:hex,compatibilityDigest:alternate,recovery,logical,restoreFloor:recovery.createdAt,
 rollback:{prepareRunId:'912',artifactId:'913',artifactDigest:'sha256:'+alternate,candidateDigest:hex}};
const envelope=(app=application,issued=0,expires=60000)=>({sha,runId:env.GITHUB_RUN_ID,issuedAt:date(issued),expiresAt:date(expires),application:app});

test('logical capture is a separate non-promoting shape and routine accepts only a retained point selector',()=>{
 const parse=(input,promoting='true')=>applicationInputs({...env,KINGDOM_APPLICATION_ONLY:JSON.stringify(input),KINGDOM_IMAGE_PROMOTE:promoting});
 const point={...reviewed,profile:riskBasedApplicationProfile,point:selector};
 const capture={...baseInput,profile:recoveryPointProfile};
 assert.deepEqual(parse(point),point);
 assert.deepEqual(parse(capture,'false'),capture);
 assert.throws(()=>parse(capture));
 assert.throws(()=>parse(point,'false'));
 assert.throws(()=>parse({...point,logical:{}}));
 assert.throws(()=>parse({...point,snapshotId:snapshot.id}));
 assert.throws(()=>parse({...point,profile:compatibleApplicationProfile}));
 const rollback={deploymentId:uuid(10),receiptRunId:baseInput.receiptRunId,receiptArtifactId:baseInput.receiptArtifactId,point:selector};
 const reverse={...env,KINGDOM_IMAGE_PROMOTE:'false',KINGDOM_IMAGE_OPERATION:'image-code-rollback',KINGDOM_ROLLBACK_FROM:JSON.stringify(rollback)};
 assert.deepEqual(rollbackInputs(reverse),rollback);
 assert.throws(()=>rollbackInputs({...reverse,KINGDOM_ROLLBACK_FROM:JSON.stringify({...rollback,snapshotId:snapshot.id})}));
});

test('v2 separates point age, monthly restore qualification, and the material boundary without touching v1',()=>{
 assert.equal(checkApplicationProof(envelope(),env,clock),application);
 const native={...application,logical:undefined,snapshot};delete native.logical;
 assert.equal(checkApplicationProof(envelope(native),env,clock),native);
 assert.throws(()=>checkApplicationProof(envelope({...application,snapshot}),env,clock));
 for(const change of [
  p=>p.logical.capturedAt=date(-30*hour),p=>p.logical.expiresAt=date(3*day),
  p=>p.logical.sourceState=alternate,p=>p.logical.recipient='age1'+'b'.repeat(58),
  p=>p.recovery.createdAt=date(-35*day-1),p=>p.restoreFloor=date(-29*day),
 ]){const p=structuredClone(application);change(p);assert.throws(()=>checkApplicationProof(envelope(p),env,clock));}
 const legacy={...native,profile:compatibleApplicationProfile};delete legacy.restoreFloor;
 assert.throws(()=>checkApplicationProof(envelope(legacy),env,clock),/Independent recovery evidence is stale/);
 assert.equal(applicationProofDeadline(clock,application),clock+600000);
 assert.equal(applicationProofDeadline(clock,{...application,logical:{...logical,capturedAt:date(-30*hour+2000)}}),clock+2000);
 const full={issuedAt:date(-2*day),rehearsal:{createdAt:date(-3*day)}};
 assert.equal(restoreEvidenceFloor(full,{}),full.rehearsal.createdAt);
 assert.equal(restoreEvidenceFloor(full,{KINGDOM_RECOVERY_NOT_BEFORE:date(-day)}),date(-day));
});

test('authenticated logical receipts bind the archived run, capture clock, owner key and exact database across commits',async()=>{
 const oldSha='c'.repeat(40),runId=902;
 const bytes=Buffer.from('fixture bounded archive bytes');
 const receiptDigest='sha256:'+createHash('sha256').update(bytes).digest('hex');
 const input={...selector,receiptArtifactDigest:receiptDigest};
 const repo={id:1,full_name:repository};
 const run={id:runId,head_sha:oldSha,head_branch:branch,run_attempt:1,event:'workflow_dispatch',path:'.github/workflows/production-release.yml',
  status:'completed',conclusion:'success',actor:{login:'owner'},triggering_actor:{login:'owner'},repository:repo,head_repository:repo};
 const bound={id:runId,head_sha:oldSha,head_branch:branch,repository_id:1,head_repository_id:1};
 const archive={id:903,name:'kingdom-logical-recovery-902-1',size_in_bytes:2_876_000_000,expired:false,digest:logical.backupArtifactDigest,
  expires_at:logical.expiresAt,workflow_run:bound};
 const artifact={id:906,name:'kingdom-logical-point-verification-902-1',size_in_bytes:bytes.length,expired:false,digest:receiptDigest,
  expires_at:date(14*day),workflow_run:bound};
 const job=(name,steps)=>({name,steps:steps.map(([name,conclusion='success'])=>({name,conclusion,status:'completed'})),
  run_id:runId,run_attempt:1,head_sha:oldSha,status:'completed',conclusion:'success'});
 const jobs=[job('safety',[['Verify protected branch, owner approval rule and successful exact-commit checks']]),job('release',[
  ['Capture a logical recovery point without deploying'],['Retain the bounded logical recovery point'],
  ['Verify exact uploaded recovery receipt is visible through authenticated GitHub API'],['Verify the independently downloaded logical backup without deploying'],
  ['Retain authenticated logical recovery point receipt'],
  ['Run private backup and isolated restored-copy job; independently export encrypted recovery','skipped'],
  ['Take and independently export the fresh Gabe logical backup','skipped'],
  ['Promote the one-time compatible controller bootstrap','skipped'],
  ['Promote a compatible application image after independent recovery and read-only checks','skipped'],
 ])];
 const receipt=recoveryPointReceipt({...settings,sha:oldSha},'902',logical);
 const route='/repos/'+repository+'/actions/';
 async function consume(edit=()=>{},values=env){
  const data=structuredClone({run,archive,artifact,jobs,receipt});edit(data);
  const calls=[];
  const fetcher=async url=>{
   const path=new URL(url).pathname;
   calls.push(path);
   if(path===route+'artifacts/906/zip')return new Response(null,{status:302,headers:{location:'https://fixture.blob.core.windows.net/small.zip?sig=fixture'}});
   if(path==='/small.zip')return new Response(bytes);
   if(path.endsWith('/artifacts/906'))return Response.json(data.artifact);
   if(path.endsWith('/artifacts/903'))return Response.json(data.archive);
   if(path.endsWith('/jobs'))return Response.json({total_count:data.jobs.length,jobs:data.jobs});
   assert.match(path,/\/runs\/902(?:\/attempts\/1)?$/);return Response.json(data.run);
  };
  const result=await readProtectedRecoveryPoint(input,settings,values,riskBasedApplicationProfile,{now:()=>clock,fetcher,runCommand:async(_bin,args)=>
   args[0]==='-Z1'?'logical-recovery-point.json':JSON.stringify(data.receipt)});
  assert.ok(!calls.some(path=>path.endsWith('/903/zip')));
  return result;
 }
 assert.deepEqual(await consume(),logical);
 const boundary=await consume(x=>{
  x.archive.size_in_bytes=logicalArtifactLimitBytes;
  x.receipt.logical.plaintextBytes=4_948_726_256;
  x.receipt.logical.ciphertextBytes=logicalCiphertextLimitBytes;
 });
 assert.equal(boundary.ciphertextBytes,4_950_000_000);
 for(const mutate of [
  x=>x.run.triggering_actor.login='other',x=>x.jobs[1].steps.at(-1).conclusion='success',x=>x.jobs[1].steps.at(-2).conclusion='success',
  x=>x.jobs[1].steps.splice(-2,1),
  x=>x.archive.digest='sha256:'+alternate,x=>x.archive.expired=true,x=>x.receipt.sourceDatabase='other',
  x=>x.receipt.logical.capturedAt=date(-31*hour),x=>x.receipt.logical.ciphertextBytes=logicalCiphertextLimitBytes+1,
  x=>x.archive.size_in_bytes=logicalArtifactLimitBytes+1,x=>x.archive.size_in_bytes=logical.ciphertextBytes+50_000_001,
  x=>x.artifact.workflow_run.head_sha=sha,x=>x.jobs[1].steps.splice(4,1),
 ])await assert.rejects(consume(mutate));
 await assert.rejects(consume(undefined,{...env,KINGDOM_BACKUP_KEY_VERIFIED:'false'}));
});

test('the image comparator folds only the pinned one-line size declaration and preserves metadata',async()=>{
 const current=await readFile(new URL('../deployment/release/protocol.mjs',import.meta.url),'utf8');
 const previous=current.replace(/^export const logicalArtifactLimitBytes=.*$/m,'export const logicalCiphertextLimitBytes=2_950_000_000;');
 const runtime=(text,successor,mode=0o100644)=>gameRuntimeHash({
  lstat:async path=>({mode,uid:1000,gid:1000,isFile:()=>true,isDirectory:()=>!path.endsWith('.mjs')}),
  readdir:async path=>text===null?[]:[{'.':'deployment',deployment:'release','deployment/release':'protocol.mjs'}[path]],
  readFile:async()=>Buffer.from(text)
 },{createHash},successor);
 const before=await runtime(previous,false);
 assert.equal(await runtime(current,true),before);
 assert.notEqual(await runtime(current,true,0o100755),before);
 for(const [text,side] of [[null,true],[previous,true],[current,false],[current+' ',true],[previous+' ',false]])
  await assert.rejects(runtime(text,side),/protocol/);
});

test('bootstrap refuses any product diff, requires exact image/runtime, and retains the old one-hour proof',async()=>{
 const raw=path=>Buffer.from(`:100644 100644 ${sha} ${baseInput.baselineSha} M\0${path}\0`);
 const workflow='.github/workflows/production-release.yml';
 const delta=Buffer.from(Object.entries(captureCorrection).map(([path,oid])=>`:100644 100644 ${sha} ${oid} M\0${path}\0`).join(''));
 const bootstrap=changes=>inspectBootstrapChange(Buffer.concat([raw(workflow),changes]),bootstrapPredecessor.sourceSha,sha);
 assert.equal(bootstrap(delta).classification,'bootstrap');
 checkStoragePredecessor(delta);
 for(const altered of [delta.subarray(0,-1),Buffer.alloc(0),Buffer.from(delta.toString().replace('100644','100755')),
  Buffer.from(delta.toString().replace(Object.values(captureCorrection)[0],baseInput.baselineSha)),
  Buffer.concat([delta,delta]),Buffer.concat([delta,raw('knights-reforged/src/land.ts')])]){
  assert.throws(()=>bootstrap(altered));assert.throws(()=>checkStoragePredecessor(altered));
 }
 assert.throws(()=>inspectApplicationChange(raw(workflow),bootstrapPredecessor.sourceSha,sha));
 const info={Os:'linux',Architecture:'amd64',Config:{User:'node',Labels:{'org.opencontainers.image.revision':sha}},RootFS:{Layers:Array(12).fill('sha256:'+hex)}};
 const to=env.KINGDOM_RELEASE_IMAGE_REFERENCE;
 function runner(change=()=>{}){
  return async(_binary,args)=>{
   const candidate=args.includes(to),returned=structuredClone(info);
   if(args[0]==='image'){if(candidate)change(returned);return JSON.stringify([returned]);}
   assert.ok(args.includes('--pull=never')&&args.includes('--read-only'));return hex;
  };
 }
 await verifyBootstrapRuntime(bootstrapPredecessor.imageReference,to,{run:runner()});
 await assert.rejects(verifyBootstrapRuntime(bootstrapPredecessor.imageReference,to,{run:runner(x=>{x.RootFS.Layers[0]='sha256:'+alternate;})}));
 assert.throws(()=>qualifiedRollbackTarget(bootstrapPredecessor.sourceSha));
 const fresh={...logical,capturedAt:date(-30*60_000)};
 const freshRecovery={...recovery,createdAt:date(-29*day)};
 const paired={...application,profile:applicationBootstrapProfile,change:{...application.change,classification:'bootstrap'},
  baselineSha:bootstrapPredecessor.sourceSha,baselineImage:bootstrapPredecessor.imageReference,logical:fresh,recovery:freshRecovery};
 assert.deepEqual(checkApplicationProof(envelope(paired),env,clock),paired);
 const currentImage={candidate:{sha,reference:to,prepareRunId:'912',candidateDigest:hex},artifactId:'913',artifactDigest:'sha256:'+alternate};
 const origin={app:paired,fromDeploymentId:uuid(9),currentImage};
 const receipt={artifactId:recovery.archiveId,authentication:{artifactZipSha256:recovery.archiveZipSha256,recipient},recovery:freshRecovery};
 assert.equal(bootstrapReverseApplication(origin,{logical:fresh},receipt,recovery.authenticationArtifactId).baselineSha,sha);
 assert.throws(()=>bootstrapReverseApplication(origin,{logical},receipt,recovery.authenticationArtifactId),/differs/);
 const guard=await prepareRollbackCommand();
 assert.ok(Buffer.byteLength(guard.command)<24000);
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 const payload={protocol:bootstrapRollbackProtocol,repository,branch,approvalEnvironment:'production',runId:'901',issuedAt:date(),expiresAt:date(60000),
  projectId:settings.projectId,environmentId:settings.environmentId,gameServiceId:settings.gameServiceId,origin:settings.origin,sourceHost:settings.sourceHost,
  sourceDatabase:settings.sourceDatabase,fromDeploymentId:uuid(9),fromImageReference:to,sourceSha:bootstrapPredecessor.sourceSha,
  imageReference:bootstrapPredecessor.imageReference,candidateDigest:bootstrapPredecessor.candidateDigest,guardDigest:guard.guardDigest,
  schemaDigest:hex,sourceState:hex,recovery:{createdAt:fresh.capturedAt,expiresAt:fresh.expiresAt,bindingSha256:hex}};
 const runtime={NODE_ENV:'production',KINGDOM_AUTOMATED_RELEASES:'1',KINGDOM_RELEASE_ARTIFACT_KIND:'oci-image-v1',
  KINGDOM_RELEASE_VERIFY_KEY:publicKey.export({type:'spki',format:'pem'}),KINGDOM_RELEASE_SHA:bootstrapPredecessor.sourceSha,
  KINGDOM_RELEASE_IMAGE_REFERENCE:bootstrapPredecessor.imageReference,KINGDOM_RELEASE_IMAGE_DIGEST:bootstrapPredecessor.imageReference.split('@')[1],
  RAILWAY_PROJECT_ID:settings.projectId,RAILWAY_ENVIRONMENT_ID:settings.environmentId,RAILWAY_SERVICE_ID:settings.gameServiceId,
  RAILWAY_DEPLOYMENT_ID:uuid(11),APP_ORIGIN:settings.origin,DATABASE_URL:'postgres://fixture:fixture@db.railway.internal/railway'};
 const context={now:clock,guardDigest:guard.guardDigest,candidateDigest:bootstrapPredecessor.candidateDigest,
  imageIdentity:{policy:imagePolicy,repository,sha:bootstrapPredecessor.sourceSha,platform:'linux/amd64',candidateDigest:bootstrapPredecessor.candidateDigest}};
 assert.deepEqual(verifyRollbackProof(signProof(payload,privateKey),runtime,context),payload);
 assert.throws(()=>verifyRollbackProof(signProof({...payload,protocol:codeRollbackProtocol},privateKey),runtime,context));
 assert.throws(()=>verifyRollbackProof(signProof({...payload,recovery:{...payload.recovery,createdAt:date(-hour)}},privateKey),runtime,context));
});

test('the daily and one-time claims are exact conditional creates and failed acknowledgments are not retried by the caller',async()=>{
 const seen=[];
 const client={send:async command=>{seen.push(command.input);if(seen.length===2)throw Error('ambiguous');
  return {$metadata:{httpStatusCode:200}};}};
 await claimRecoveryControl(client,'fixture','kingdom-release-control/logical/2026-12-30.json',{runId:env.GITHUB_RUN_ID});
 await assert.rejects(claimRecoveryControl(client,'fixture','kingdom-release-control/bootstrap/'+uuid(9)+'.json',{runId:env.GITHUB_RUN_ID}));
 assert.equal(seen.length,2);
 assert.ok(seen.every(input=>input.IfNoneMatch==='*'));
 await assert.rejects(claimRecoveryControl(client,'fixture','kingdom-logical/other.json',{}));
 assert.equal(seen.length,2);
});


test('a healthy guarded reverse restores only the exact pre-deploy command without a deploy or retry',async()=>{
 const target={projectId:uuid(1),environmentId:uuid(2),serviceId:uuid(3)},id=uuid(20),patchId=uuid(21);
 const reference=bootstrapPredecessor.imageReference,temporary='node --import=fixture',normal=['node deployment/migrate.mjs'];
 const identity={id,...target,status:'SUCCESS',createdAt:date(-hour),updatedAt:date(-hour+1000),
  deploymentStopped:false,instances:[{id:'one-replica',status:'RUNNING'}]};
 function fixture(mode){
  let staged,committed=false;const calls=[];
  const configuration=()=>{
   const command=committed?normal:[temporary];
   return {game:{source:{image:reference,repo:null},serviceId:target.serviceId,environmentId:target.environmentId,
    startCommand:'node deployment/start.mjs',preDeployCommand:command,healthcheckPath:'/healthz',healthcheckTimeout:120,
    numReplicas:1,restartPolicyType:'ON_FAILURE',rootDirectory:'/knights-reforged',
    latestDeployment:identity,activeDeployments:[identity]},inFlight:{edges:[]},
    project:{id:target.projectId,name:'merry-patience',environments:{edges:[{node:{id:target.environmentId,projectId:target.projectId,deletedAt:null}}],
     pageInfo:{hasNextPage:false,hasPreviousPage:false}}},
    environment:{id:target.environmentId,projectId:target.projectId,name:'production',config:{services:{
     [target.serviceId]:{source:{image:reference},deploy:{preDeployCommand:command},variables:{PRIVATE:{value:'unchanged'}}}}}},
    pending:committed?null:staged??null};
  };
  const api=async(query,variables)=>{
   const name=query.match(/^(?:query|mutation) (\w+)/)[1];calls.push(name);
   if(name==='KingdomImageDeployment')return {deployment:{...identity,meta:{image:reference}}};
   if(name==='KingdomImageInspect')return structuredClone(configuration());
   if(name==='KingdomImageStage'){
    staged={id:patchId,environmentId:target.environmentId,status:'STAGED',appliedAt:null,lastAppliedError:null,createdAt:date(),updatedAt:date(),
     patch:variables.input};
    if(mode==='foreign')staged.patch.services[uuid(99)]={variables:{}};
    return {environmentStageChanges:structuredClone(staged)};
   }
   if(name==='KingdomImageCommit'){
    assert.match(query,/skipDeploys:true/);committed=true;
    if(mode==='lost')throw Error('uncertain acknowledgement');
    return {environmentPatchCommitStaged:'commit-workflow'};
   }
   if(name==='KingdomImageWorkflow')return {workflowStatus:{status:'Complete',error:null}};
   if(name==='KingdomImageReceipt')return {...configuration(),receipt:{...staged,status:'COMMITTED',appliedAt:date(1),updatedAt:date(1)}};
   assert.fail(name);
  };
  return {api,calls};
 }
 const good=fixture('ok');
 await restoreDefaultPreDeploy(target,id,reference,temporary,good);
 assert.deepEqual(good.calls,['KingdomImageDeployment','KingdomImageInspect','KingdomImageStage','KingdomImageInspect',
  'KingdomImageCommit','KingdomImageWorkflow','KingdomImageReceipt']);
 const lost=fixture('lost');
 await assert.rejects(restoreDefaultPreDeploy(target,id,reference,temporary,lost),/uncertain acknowledgement/);
 assert.equal(lost.calls.filter(x=>x==='KingdomImageCommit').length,1);
 const foreign=fixture('foreign');
 await assert.rejects(restoreDefaultPreDeploy(target,id,reference,temporary,foreign));
 assert.ok(!foreign.calls.includes('KingdomImageCommit'));
});

test('bootstrap accepts only the authenticated WORKDIR timestamp delta for the reviewed OS',async()=>{
 // Exact 93-byte layers from images 18125540325 and 18371232019, authenticated in run 53067647268.
 const oldGzip=Buffer.from('H4sIAAAAAAAA/0osKNBnoDEwMDAwMDc1BdMGBgboNJhtaGpsaGJmZmhsaMJgYGhgYGzAoGBKa4eBQGlxSWIRg4EBpeage24UjIJRMAoGOQAEAAD//2BJYv8ABgAA','base64');
 const newGzip=Buffer.from('H4sIAAAAAAAA/0osKNBnoDEwMDAwMDc1BdMGBgboNJhtaGpsaGpqbmxmZMRgYGhgYGzKoGBKa4eBQGlxSWIRg4EBpeage24UjIJRMAoGOQAEAAD//8YnDYAABgAA','base64');
 const os=[
  'ec942b7e34ffedd8bc90eaa194d0b91defc1448e9ba4e797e025c7fcb0bbc7c2','e30e0df2eac5f8d495f2d325d55f7cab6eea2db4f2673227285a4256473a92f5',
  'f2345991c2d691e26069b64262fcf5a2ed1935a9d38f62036ca20647380901e1','24dc44f70919ec8256f01328063cb6b2e9c523d7e5ccf08482a3b3d806a72a81',
  '637e406e5d4c6031f12d106edc7e4ae244f96d77b93e400866c423a5ad58503f',
 ].map(value=>'sha256:'+value);
 const from=bootstrapPredecessor.imageReference,to=env.KINGDOM_RELEASE_IMAGE_REFERENCE;
 const dig=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
 function fixture({blob=newGzip,changeInfo=()=>{},changeConfig=()=>{},gameHash=hex}={}){
  const values=new Map(),blobs=new Map();
  const requests=[];
  const specs=[[from,oldGzip,'2026-12-29T07:35:40.518555771Z'],[to,blob,'2027-01-01T00:47:19.601700692Z']];
  for(const [reference,gzip,created] of specs){
   const diffIds=[...os,dig(gunzipSync(gzip)),...Array(11).fill(dig(Buffer.from('runtime layer')))];
   const config={os:'linux',architecture:'amd64',config:{WorkingDir:'/app'},rootfs:{type:'layers',diff_ids:diffIds},
    history:Array.from({length:17},(_,i)=>i===5?{created,created_by:'WORKDIR /app',comment:'buildkit.dockerfile.v0'}:{created_by:'fixture'})};
   if(reference===to)changeConfig(config);
   const configBytes=Buffer.from(JSON.stringify(config));
   const descriptor=(bytes,mediaType)=>{const digest=dig(bytes);blobs.set(digest,bytes);return {digest,size:bytes.length,mediaType};};
   const configDescriptor=descriptor(configBytes,'application/vnd.docker.container.image.v1+json');
   const layers=Array(17).fill({});layers[5]=descriptor(gzip,'application/vnd.docker.image.rootfs.diff.tar.gzip');
   const info={Id:configDescriptor.digest,Os:'linux',Architecture:'amd64',Config:{WorkingDir:'/app',User:'node'},RootFS:{Layers:diffIds}};
   if(reference===to)changeInfo(info);
   values.set(reference,{info,manifest:{config:configDescriptor,layers}});
  }
  return {requests,run:async(_binary,args)=>{
   const reference=[from,to].find(value=>args.includes(value));assert.ok(reference);
   if(args[0]==='image')return JSON.stringify([values.get(reference).info]);
   assert.ok(args.includes('--pull=never')&&args.includes('--read-only')&&args.includes('none'));
   return reference===to?gameHash:hex;
  },registry:{manifest:async digest=>{
   const reference=imageRepository+'@'+digest;requests.push(reference);return {value:values.get(reference).manifest};
  },blob:async({digest,size},limit)=>{
   const bytes=blobs.get(digest);assert.equal(bytes.length,size);assert.ok(size<=limit);return bytes;
  }}};
 }
 const good=fixture();
 assert.deepEqual(await verifyBootstrapRuntime(from,to,good),{workdirTimestampNormalized:true});
 assert.deepEqual(good.requests,[from,to]);
 await assert.rejects(verifyBootstrapRuntime(from,to,{run:good.run}),/Authenticated WORKDIR/);
 const fileChange=fixture({gameHash:alternate});
 await assert.rejects(verifyBootstrapRuntime(from,to,fileChange),/built game runtime/);
 assert.equal(fileChange.requests.length,0);
 await assert.rejects(verifyBootstrapRuntime(from,to,fixture({changeInfo:x=>{x.Config.User='root';}})),/runtime configuration/);
 await assert.rejects(verifyBootstrapRuntime(from,to,fixture({changeInfo:x=>{x.RootFS.Layers[0]='sha256:'+alternate;}})),/reviewed OS base/);
 await assert.rejects(verifyBootstrapRuntime(from,to,fixture({changeInfo:x=>{x.Id='sha256:'+alternate;}})));
 await assert.rejects(verifyBootstrapRuntime(from,to,fixture({changeConfig:x=>{x.history[5].created_by='RUN mkdir /app';}})));
 for(const created of ['2020-01-01T00:00:00Z','2027-01-01T01:05:00Z','2027-02-30T00:47:19Z','missing timestamp']){
  await assert.rejects(verifyBootstrapRuntime(from,to,fixture({changeConfig:x=>{x.history[5].created=created;}})),
   {code:'WORKDIR_EVIDENCE_REJECTED'});
 }

 const badChecksum=gunzipSync(newGzip);
 badChecksum[153]=badChecksum[153]===48?49:48;
 const checksumChange=gzipSync(badChecksum);checksumChange[9]=0xff;
 await assert.rejects(verifyBootstrapRuntime(from,to,fixture({blob:checksumChange})),{code:'WORKDIR_EVIDENCE_REJECTED'});

 const tar=gunzipSync(newGzip);
 tar.write('0000777\0',100,'latin1');
 tar.fill(32,148,156);
 tar.write(tar.subarray(0,512).reduce((sum,byte)=>sum+byte,0).toString(8).padStart(6,'0')+'\0 ',148,'latin1');
 const modeChange=gzipSync(tar);modeChange[9]=0xff;
 await assert.rejects(verifyBootstrapRuntime(from,to,fixture({blob:modeChange})),{code:'WORKDIR_EVIDENCE_REJECTED'});
 const extraMember=Buffer.concat([newGzip,gzipSync(Buffer.alloc(1))]);
 await assert.rejects(verifyBootstrapRuntime(from,to,fixture({blob:extraMember})));
});

test('registry blob access authenticates bytes without forwarding credentials to the CDN',async()=>{
 const bytes=Buffer.from('bounded fixture');
 const digest='sha256:'+createHash('sha256').update(bytes).digest('hex');
 const descriptor={size:bytes.length,digest};
 function fixture({origin='https://pkg-containers.githubusercontent.com',content=bytes}={}){
  return registryClient('fixture-only',{fetcher:async (url,options)=>{
   if(url.includes('/token?')){
    assert.equal(options.headers.authorization,'Basic '+Buffer.from('catillatio:fixture-only').toString('base64'));
    return Response.json({token:'fixture-bearer'});
   }
   if(url.includes('/blobs/')){
    assert.equal(options.headers.authorization,'Bearer fixture-bearer');assert.equal(options.redirect,'manual');
    return new Response(null,{status:307,headers:{location:origin+'/fixture'}});
   }
   assert.equal(url,origin+'/fixture');assert.deepEqual(options.headers,{'accept-encoding':'identity'});
   assert.equal(options.redirect,'error');
   return new Response(content);
  }});
 }
 assert.deepEqual(await fixture().blob(descriptor,512),bytes);
 await assert.rejects(fixture({origin:'https://untrusted.invalid'}).blob(descriptor,512));
 await assert.rejects(fixture({content:Buffer.alloc(bytes.length)}).blob(descriptor,512));
 await assert.rejects(fixture().blob(descriptor,bytes.length-1));
});
