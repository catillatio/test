// GitHub/GHCR preparation and verification only. No Railway, SQL, signing or
// backup credentials. Provider output stays private; the CLI prints fixed stages.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {mkdir,readFile,writeFile,mkdtemp,rm,readdir,lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {crc32,inflateRawSync} from 'node:zlib';
import {candidateDigest} from './candidate.mjs';
import {checkImageRequest,checkImageRequestShape,checkNoImageRequest,checkImageCandidate,checkImageIdentity,imageRepository,imagePackage,imageDigest,imagePolicy,definitionDigest,imageRegistrySetup} from './image-policy.mjs';

const media=['application/vnd.oci.image.manifest.v1+json','application/vnd.docker.distribution.manifest.v2+json'];
const sha256=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const packageApi='https://api.github.com/users/catillatio/packages/container/'+imagePackage;
const packageScope='repository:catillatio/'+imagePackage+':pull';
export async function boundedBody(response,max=2000000){
 const chunks=[];let count=0;
 try{for await(const part of response.body){count+=part.length;assert.ok(count<=max);chunks.push(part);}return Buffer.concat(chunks);}
 catch{await response.body?.cancel().catch(()=>{});throw new Error('Image response rejected.');}
}
async function checkedResponse(response,max){
 if(!response.ok){await response.body?.cancel();throw new Error('Image evidence unavailable.');}
 return boundedBody(response,max);
}
export function checkRegistryManifest(raw,expected,header,configDigest){
 assert.match(expected,imageDigest);assert.equal(header,expected);assert.equal(sha256(raw),expected);
 const value=JSON.parse(raw.toString('utf8'));assert.equal(value.schemaVersion,2);assert.ok(media.includes(value.mediaType));assert.equal(value.manifests,undefined);
 assert.match(value.config?.digest??'',imageDigest);if(configDigest!==undefined)assert.equal(value.config.digest,configDigest);
 assert.ok(Array.isArray(value.layers)&&value.layers.length>0&&value.layers.length<=64);
 for(const layer of value.layers){assert.match(layer.digest??'',imageDigest);assert.ok(Number.isSafeInteger(layer.size)&&layer.size>0);}
 return value;
}
export function checkImageConfiguration(info,definition){
 assert.equal(info.Os,'linux');assert.equal(info.Architecture,'amd64');assert.equal(info.Id,definition.configDigest);
 assert.equal(info.Config.User,'node');assert.deepEqual(info.Config.Entrypoint,['docker-entrypoint.sh']);assert.deepEqual(info.Config.Cmd,['node','deployment/start.mjs']);
 assert.equal(info.Config.Labels?.['org.opencontainers.image.revision'],definition.sha);
 assert.equal(info.Config.WorkingDir,'/app');
 assert.ok(Array.isArray(info.Config.Env));
 for(const entry of info.Config.Env)assert.doesNotMatch(entry,/^(?:DATABASE_URL|RAILWAY_TOKEN|GH_TOKEN|GITHUB_TOKEN|[^=]*(?:PASSWORD|SECRET|SIGNING_KEY|BACKUP_PROOF))=/i);
 return info;
}
export function command(executable,args,{input,timeout=120000,maxBuffer=2000000,trim=true,encoding='utf8'}={}){
 return new Promise((resolve,reject)=>{
  const env={...process.env};for(const k of Object.keys(env))if(/TOKEN|SECRET|PASSWORD|PRIVATE_KEY|SIGNING_KEY|ACCESS_KEY|DATABASE_URL|BACKUP_PROOF/i.test(k))delete env[k];
  const task=execFile(executable,args,{env,encoding,timeout,maxBuffer},(error,stdout)=>error?reject(new Error('Image command rejected.')):resolve(trim?stdout.trim():stdout));
  task.stdin.on('error',()=>reject(new Error('Image command input rejected.')));
  if(input===undefined)task.stdin.end();else task.stdin.end(input);
 });
}
export async function checkBuildTree(root=new URL('../../',import.meta.url).pathname,{run=command}={}){
 const dirs=['src','views','public','rulesets','migrations','deployment'],files=['Dockerfile','.dockerignore','package.json','package-lock.json','tsconfig.json'];
 const text=await run('git',['-C',root,'ls-tree','-rz','HEAD','--',...dirs,...files],{trim:false}),tracked=new Map();
 for(const row of text.split('\0').filter(Boolean)){
  const match=/^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/.exec(row);assert.ok(match);tracked.set(match[3],{mode:match[1]==='100755'?0o755:0o644,hash:match[2]});
 }
 assert.ok(tracked.size>0);const seen=new Set();
 async function visit(relative){
  const path=join(root,relative),stat=await lstat(path);assert.equal(stat.isSymbolicLink(),false);
  if(stat.isDirectory()){for(const entry of await readdir(path))await visit(relative+'/'+entry);return;}
  assert.equal(stat.isFile(),true);const expected=tracked.get(relative);assert.ok(expected,'Uncommitted build input rejected.');
  const bytes=await readFile(path);assert.equal(createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex'),expected.hash);
  // Git records executable/non-executable, not umask-derived read/write bits.
  assert.equal((stat.mode&0o111)!==0,expected.mode===0o755);seen.add(relative);
 }
 for(const entry of [...dirs,...files])await visit(entry);
 assert.deepEqual([...seen].sort(),[...tracked.keys()].sort());
}
export function registryClient(token,{fetcher=globalThis.fetch,requireReadOnly=false}={}){
 assert.ok(typeof token==='string'&&token.trim()&&!/[\r\n]/.test(token));
 let bearer;
 const get=async(url,headers={},redirect='error',signal)=>fetcher(url,{headers,redirect,cache:'no-store',
  signal:AbortSignal.any([AbortSignal.timeout(30000),...(signal?[signal]:[])])});
 async function pullHeaders(signal){
  if(!bearer){
   const response=await get('https://ghcr.io/token?service=ghcr.io&scope='+encodeURIComponent(packageScope),{authorization:'Basic '+Buffer.from('catillatio:'+token).toString('base64')},'error',signal);
   const value=JSON.parse((await checkedResponse(response)).toString('utf8'));assert.ok(typeof value.token==='string'&&value.token&&!/[\r\n]/.test(value.token));bearer=value.token;
  }
  return {authorization:'Bearer '+bearer};
 }
 return {
  async privatePackage(){
   const response=await get(packageApi,{authorization:'Bearer '+token,accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'});
   const value=JSON.parse((await checkedResponse(response)).toString('utf8'));
   assert.equal(value.name,imagePackage);assert.equal(value.package_type,'container');assert.equal(value.visibility,'private');
   if(requireReadOnly)assert.deepEqual((response.headers.get('x-oauth-scopes')??'').split(',').map(s=>s.trim()).filter(Boolean).sort(),['read:packages']);
   return true;
  },
  async manifest(digest,signal){
   assert.match(digest,imageDigest);
   const response=await get('https://ghcr.io/v2/catillatio/'+imagePackage+'/manifests/'+digest,{...await pullHeaders(signal),accept:media.join(', ')},'error',signal);
   const raw=await checkedResponse(response);return {raw,value:checkRegistryManifest(raw,digest,response.headers.get('docker-content-digest'))};
  },
  async blob({digest,size},limit,signal){
   assert.match(digest,imageDigest);
   assert.ok(Number.isSafeInteger(size)&&size>0&&size<=limit);
   const encoding={'accept-encoding':'identity'};
   let response=await get('https://ghcr.io/v2/catillatio/'+imagePackage+'/blobs/'+digest,{...await pullHeaders(signal),...encoding},'manual',signal);
   if(response.status===302||response.status===307){
    const location=new URL(response.headers.get('location'));
    await response.body?.cancel();
    assert.equal(location.origin,'https://pkg-containers.githubusercontent.com');
    assert.ok(!location.username&&!location.password&&!location.hash);
    response=await get(location.href,encoding,'error',signal);
   }
   assert.ok([null,'identity'].includes(response.headers.get('content-encoding')));
   const raw=await checkedResponse(response,size);
   assert.equal(raw.length,size);assert.equal(sha256(raw),digest);
   return raw;
  }
 };
}
export async function probeImage(reference,definition,{run=command,dockerConfig}={}){
 const prefix=dockerConfig?['--config',dockerConfig]:[];
 const info=JSON.parse(await run('docker',[...prefix,'image','inspect',reference]))[0];checkImageConfiguration(info,definition);
 const probe="import fs from 'node:fs';import {candidateDigest} from './deployment/release/candidate.mjs';console.log(JSON.stringify({identity:JSON.parse(fs.readFileSync('deployment/image-identity.json','utf8')),candidate:await candidateDigest(),uid:process.getuid(),arch:process.arch,os:process.platform,cwd:process.cwd()}));";
 const value=JSON.parse(await run('docker',[...prefix,'run','--rm','--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--entrypoint','node',reference,'--input-type=module','-e',probe]));
 assert.equal(value.uid,1000);assert.equal(value.arch,'x64');assert.equal(value.os,'linux');assert.equal(value.cwd,'/app');assert.equal(value.candidate,definition.candidateDigest);
 assert.deepEqual(checkImageIdentity(value.identity,definition.sha,definition.candidateDigest),definition.identity);return info;
}
// Run inside the already authenticated linux/amd64 image. Compare actual
// runtime bytes and metadata, excluding only the one-time admission surface.
export async function gameRuntimeHash(fs,crypto,successor){
 // Only this literal declaration can differ. Both complete files must match
 // their reviewed hashes, and both must hash as the original after folding.
 let protocolSeen=false;
 const excluded=new Set(['deployment/image-identity.json','deployment/migrate.mjs','deployment/release/application-policy.mjs','deployment/release/application-state.mjs']);
 const hash=crypto.createHash('sha256');
 async function walk(path){
  if(excluded.has(path))return;
  const stat=await fs.lstat(path);
  hash.update(JSON.stringify([path,stat.mode,stat.uid,stat.gid])+'\n');
  if(path==='deployment/release/protocol.mjs'){
   if(!stat.isFile())throw new Error('Missing regular release protocol.');
   const bytes=await fs.readFile(path);
   const original='4d17d962c2962848169e739c4854be8ddf2ceb8fc6ce409d46f68c7bb756b33e';
   const corrected='fee9c143c7fe8819db999f63fa178fcb72d14d1af1e1d286877253b94f950191';
   const digest=data=>crypto.createHash('sha256').update(data).digest('hex');
   if(digest(bytes)!==(successor?corrected:original))throw new Error('Unexpected release protocol.');
   const canonical=successor?Buffer.from(bytes.toString().replace(
    'export const logicalArtifactLimitBytes=5_000_000_000,logicalCiphertextLimitBytes=logicalArtifactLimitBytes-50_000_000;',
    'export const logicalCiphertextLimitBytes=2_950_000_000;')):bytes;
   if(digest(canonical)!==original)throw new Error('Substantive release protocol difference.');
   hash.update(String(canonical.length)+'\n').update(canonical);
   protocolSeen=true;
  }else if(stat.isDirectory()){
   for(const name of (await fs.readdir(path)).sort())await walk(path==='.'?name:path+'/'+name);
  }else if(stat.isSymbolicLink())hash.update(JSON.stringify(await fs.readlink(path))+'\n');
  else{
   if(!stat.isFile())throw new Error('Unexpected runtime file type.');
   hash.update(String(stat.size)+'\n').update(await fs.readFile(path));
  }
 }
 await walk('.');
 if(!protocolSeen)throw new Error('Missing release protocol.');
 return hash.digest('hex');
}

// The five OS diffIDs from the verified Node linux/amd64 config 98f9bb57….
// The timestamp exception applies only to the reviewed WORKDIR layer above this base.
const bootstrapOsLayers=[
 'sha256:ec942b7e34ffedd8bc90eaa194d0b91defc1448e9ba4e797e025c7fcb0bbc7c2',
 'sha256:e30e0df2eac5f8d495f2d325d55f7cab6eea2db4f2673227285a4256473a92f5',
 'sha256:f2345991c2d691e26069b64262fcf5a2ed1935a9d38f62036ca20647380901e1',
 'sha256:24dc44f70919ec8256f01328063cb6b2e9c523d7e5ccf08482a3b3d806a72a81',
 'sha256:637e406e5d4c6031f12d106edc7e4ae244f96d77b93e400866c423a5ad58503f',
];
// SHA-256 of the audited single-directory 1536-byte tar with only its mtime
// and checksum fields zeroed. This pins every other header and padding byte.
const bootstrapWorkdirTar='sha256:d0c6ad4f9419df4936d24edf0d415ce50e2ac2732bf8bc8498bc8a6ac7e3b21f';

async function verifyBootstrapWorkdir(reference,image,registry,signal){
 const index=bootstrapOsLayers.length;
 const {value:manifest}=await registry.manifest(reference.split('@')[1],signal);
 assert.equal(manifest.config.digest,image.id);
 assert.equal(manifest.config.mediaType,'application/vnd.docker.container.image.v1+json');
 assert.equal(manifest.layers.length,image.layers.length);
 const config=JSON.parse(await registry.blob(manifest.config,32*1024,signal));
 assert.equal(config.os,'linux');assert.equal(config.architecture,'amd64');
 assert.equal(config.config.WorkingDir,'/app');
 assert.equal(config.rootfs.type,'layers');assert.deepEqual(config.rootfs.diff_ids,image.layers);
 const history=config.history.filter(entry=>entry.empty_layer!==true);
 assert.equal(history.length,image.layers.length);
 assert.equal(history[index].created_by,'WORKDIR /app');
 assert.equal(history[index].comment,'buildkit.dockerfile.v0');

 const layer=manifest.layers[index];
 assert.equal(layer.mediaType,'application/vnd.docker.image.rootfs.diff.tar.gzip');
 const gzip=await registry.blob(layer,512,signal);
 assert.equal(gzip.subarray(0,10).toString('hex'),'1f8b08000000000000ff');
 const deflate=gzip.subarray(10,-8);
 const {buffer:tar,engine}=inflateRawSync(deflate,{maxOutputLength:1536,info:true});
 assert.equal(engine.bytesWritten,deflate.length);
 assert.equal(tar.length,1536);
 assert.equal(gzip.readUInt32LE(gzip.length-4),tar.length);
 assert.equal(gzip.readUInt32LE(gzip.length-8),crc32(tar));
 assert.equal(sha256(tar),image.layers[index]);
 const mtime=tar.toString('latin1',136,148),checksum=tar.toString('latin1',148,156);
 assert.match(mtime,/^[0-7]{11}\0$/);assert.match(checksum,/^[0-7]{6}\0 $/);
 const created=history[index].created;
 assert.match(created,/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/);
 const createdMs=Date.parse(created);
 assert.ok(Number.isFinite(createdMs));
 assert.equal(new Date(createdMs).toISOString().slice(0,19),created.slice(0,19));
 const mtimeSeconds=Number.parseInt(mtime,8);
 const historySeconds=Math.floor(createdMs/1000);
 // BuildKit can stamp the directory at WORKDIR start and record history at
 // completion. Bound their separation by the protected image-prepare job.
 assert.ok(mtimeSeconds>0&&mtimeSeconds<=historySeconds&&historySeconds-mtimeSeconds<=15*60);
 assert.equal(Number.parseInt(checksum,8),tar.subarray(0,512).reduce((sum,byte,i)=>sum+(i>=148&&i<156?32:byte),0));
 tar.fill(0,136,156);
 assert.equal(sha256(tar),bootstrapWorkdirTar,'The bootstrap WORKDIR layer changed outside build timestamp metadata.');
}

export async function verifyBootstrapRuntime(previous,candidate,{run=command,registry}={}){
 assert.notEqual(previous,candidate);
 const inspect=async reference=>{
  assert.ok(reference.startsWith(imageRepository+'@'));assert.match(reference.split('@')[1]??'',imageDigest);
  const [info]=JSON.parse(await run('docker',['image','inspect',reference]));
  assert.equal(info.Os,'linux');assert.equal(info.Architecture,'amd64');
  const config=structuredClone(info.Config);
  delete config.Labels?.['org.opencontainers.image.revision'];
  const layers=info.RootFS?.Layers;
  // The unchanged runtime Dockerfile adds ten COPY layers and one RUN layer.
  const runtimeLayers=11;
  assert.ok(Array.isArray(layers)&&layers.length>runtimeLayers&&layers.every(layer=>imageDigest.test(layer)));
  const script='import * as fs from "node:fs/promises";import * as crypto from "node:crypto";console.log(await ('+gameRuntimeHash.toString()+')(fs,crypto,'+(reference===candidate)+'));';
  const hash=(await run('docker',['run','--pull=never','--rm','--network','none','--read-only','--cap-drop','ALL',
   '--security-opt','no-new-privileges','--entrypoint','node',reference,'--input-type=module','-e',script],{timeout:60000})).trim();
  assert.match(hash,/^[a-f0-9]{64}$/);
  return {id:info.Id,layers,baseLayers:layers.slice(0,-runtimeLayers),config,hash};
 };
 const before=await inspect(previous),after=await inspect(candidate);
 assert.deepEqual(before.config,after.config,'The one-time bootstrap changed the runtime configuration.');
 assert.equal(before.hash,after.hash,'The one-time bootstrap changed the built game runtime.');
 if(before.baseLayers.length===after.baseLayers.length&&before.baseLayers.every((layer,i)=>layer===after.baseLayers[i]))
  return {workdirTimestampNormalized:false};

 assert.ok(registry,'Authenticated WORKDIR layer evidence is required.');
 for(const image of [before,after]){
  assert.match(image.id,imageDigest);
  assert.equal(image.layers.length,17);
  assert.deepEqual(image.baseLayers.slice(0,-1),bootstrapOsLayers,'The one-time bootstrap changed the reviewed OS base.');
 }
 const signal=AbortSignal.timeout(45000);
 try{
  await verifyBootstrapWorkdir(previous,before,registry,signal);
  await verifyBootstrapWorkdir(candidate,after,registry,signal);
  signal.throwIfAborted();
 }catch{
  throw Object.assign(new Error('The authenticated bootstrap WORKDIR evidence was rejected.'),{code:'WORKDIR_EVIDENCE_REJECTED'});
 }
 return {workdirTimestampNormalized:true};
}

async function dockerAccess(token,operation,{run=command}={}){
 assert.ok(token&&!/[\r\n]/.test(token));const folder=await mkdtemp(join(process.env.RUNNER_TEMP,'image-registry-'));
 try{
  await run('docker',['--config',folder,'login','ghcr.io','--username','catillatio','--password-stdin'],{input:token+'\n'});
  return await operation(folder);
 }finally{await rm(folder,{recursive:true,force:true});}
}
export async function authenticateImage(approval,env,{run=command,fetcher=globalThis.fetch,expectedCandidate}={}){
 const definition=checkImageCandidate(approval.candidate,{sourceSha:env.GITHUB_SHA,candidate:expectedCandidate??await candidateDigest()});
 const registry=registryClient(env.KINGDOM_IMAGE_REGISTRY_READ_TOKEN,{fetcher,requireReadOnly:imageRegistrySetup(env)==='install-read-only'});await registry.privatePackage();
 const {raw,value}=await registry.manifest(definition.manifestDigest);assert.equal(value.config.digest,definition.configDigest);
 await dockerAccess(env.KINGDOM_IMAGE_REGISTRY_READ_TOKEN,async folder=>{
  await run('docker',['--config',folder,'pull',definition.reference]);await probeImage(definition.reference,definition,{run,dockerConfig:folder});
 },{run});return raw;
}
async function githubJson(path,token,fetcher){
 const response=await fetcher('https://api.github.com/repos/catillatio/test'+path,{headers:{authorization:'Bearer '+token,accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'},redirect:'error',signal:AbortSignal.timeout(30000)});
 return JSON.parse((await checkedResponse(response)).toString('utf8'));
}
export function checkArtifactMetadata(run,artifact,jobs,env){
 for(const value of [run.id,run.run_attempt,artifact.id,artifact.workflow_run?.id])assert.ok(Number.isSafeInteger(value)&&value>0);
 assert.equal(run.id.toString(),env.KINGDOM_IMAGE_RUN_ID);assert.equal(run.head_sha,env.GITHUB_SHA);assert.equal(run.head_branch,'release/production');
 assert.equal(run.event,'workflow_dispatch');assert.equal(run.path,'.github/workflows/production-release.yml');assert.equal(run.status,'completed');assert.equal(run.conclusion,'success');
 assert.equal(run.head_repository.full_name,'catillatio/test');assert.equal(artifact.id.toString(),env.KINGDOM_IMAGE_ARTIFACT_ID);assert.equal(artifact.expired,false);
 assert.match(artifact.digest,imageDigest);assert.ok(Number.isSafeInteger(artifact.size_in_bytes)&&artifact.size_in_bytes>0&&artifact.size_in_bytes<=2000000);
 assert.equal(artifact.workflow_run.id,run.id);assert.equal(artifact.workflow_run.head_sha,env.GITHUB_SHA);
 assert.equal(artifact.name,'kingdom-image-'+env.GITHUB_SHA+'-'+run.id+'-'+run.run_attempt);
 const prepare=jobs.jobs.filter(j=>j.name==='image-prepare');assert.equal(prepare.length,1);assert.equal(prepare[0].status,'completed');assert.equal(prepare[0].conclusion,'success');
 return {prepareRunId:String(run.id),prepareRunAttempt:String(run.run_attempt)};
}
export async function readImageArtifact(env,{fetcher=globalThis.fetch,runCommand=command,expectedCandidate,minRetainedUntil}={}){
 checkImageRequest({...env,KINGDOM_IMAGE_OPERATION:'image-release'});
 const get=path=>githubJson(path,env.GH_TOKEN,fetcher),run=await get('/actions/runs/'+env.KINGDOM_IMAGE_RUN_ID),artifact=await get('/actions/artifacts/'+env.KINGDOM_IMAGE_ARTIFACT_ID),jobs=await get('/actions/runs/'+env.KINGDOM_IMAGE_RUN_ID+'/jobs?per_page=100');
 const provenance=checkArtifactMetadata(run,artifact,jobs,env);
 if(minRetainedUntil!==undefined){
  assert.ok(Number.isFinite(minRetainedUntil)&&Date.parse(artifact.expires_at)>=minRetainedUntil,
   'The image artifact does not cover the rollback retention window.');
 }
 const response=await fetcher('https://api.github.com/repos/catillatio/test/actions/artifacts/'+env.KINGDOM_IMAGE_ARTIFACT_ID+'/zip',{headers:{authorization:'Bearer '+env.GH_TOKEN,accept:'application/vnd.github+json'},redirect:'manual',signal:AbortSignal.timeout(30000)});
 assert.ok([302,307].includes(response.status));const location=new URL(response.headers.get('location'));await response.body?.cancel();
 assert.equal(location.protocol,'https:');assert.ok(!location.username&&!location.password);
 assert.ok(/^[a-z0-9-]+\.blob\.core\.windows\.net$/.test(location.hostname)||location.hostname==='results-receiver.actions.githubusercontent.com'||location.hostname==='run-artifacts.githubusercontent.com');
 // Signed download location stays in memory; NEVER forward the GitHub token.
 const download=await fetcher(location.href,{redirect:'error',signal:AbortSignal.timeout(30000)}),zip=await checkedResponse(download,2000000);assert.equal(sha256(zip),artifact.digest);
 const folder=await mkdtemp(join(env.RUNNER_TEMP,'image-artifact-'));
 try{
  const path=join(folder,'candidate.zip');await writeFile(path,zip,{mode:0o600});
  const entries=(await runCommand('unzip',['-Z1',path])).split(/\r?\n/);assert.deepEqual(entries.slice().sort(),['candidate.json','manifest.json']);
  const candidate=JSON.parse(await runCommand('unzip',['-p',path,'candidate.json'])),raw=Buffer.from(await runCommand('unzip',['-p',path,'manifest.json'],{trim:false}));
  checkImageCandidate(candidate,{sourceSha:env.GITHUB_SHA,candidate:expectedCandidate??await candidateDigest()});assert.deepEqual({prepareRunId:candidate.prepareRunId,prepareRunAttempt:candidate.prepareRunAttempt},provenance);
  assert.equal(candidate.manifestDigest,env.KINGDOM_IMAGE_MANIFEST_DIGEST);checkRegistryManifest(raw,candidate.manifestDigest,candidate.manifestDigest,candidate.configDigest);
  return {candidate,artifactId:String(artifact.id),artifactDigest:artifact.digest,definitionDigest:definitionDigest(candidate)};
 }finally{await rm(folder,{recursive:true,force:true});}
}
async function publish(env){
 checkImageRequest({...env,KINGDOM_IMAGE_OPERATION:'image-prepare'});
 assert.equal(await command('git',['rev-parse','HEAD']),env.GITHUB_SHA);assert.equal(await command('git',['status','--porcelain','--untracked-files=no']),'');
 await checkBuildTree();
 const registry=registryClient(env.KINGDOM_IMAGE_REGISTRY_READ_TOKEN);await registry.privatePackage(); // must exist and already be private, before any game push
 const local='kingdom-come:image-candidate',info=JSON.parse(await command('docker',['image','inspect',local]))[0];
 const definition={policy:imagePolicy,repository:'catillatio/test',branch:'release/production',sha:env.GITHUB_SHA,candidateDigest:await candidateDigest(),platform:'linux/amd64',
  reference:'',manifestDigest:'',configDigest:info.Id,prepareRunId:env.GITHUB_RUN_ID,prepareRunAttempt:env.GITHUB_RUN_ATTEMPT,
  identity:{policy:imagePolicy,repository:'catillatio/test',sha:env.GITHUB_SHA,candidateDigest:await candidateDigest(),platform:'linux/amd64'}};
 await probeImage(local,definition);
 await dockerAccess(env.GITHUB_TOKEN,async folder=>{
  const tag=imageRepository+':'+env.GITHUB_SHA+'-'+env.GITHUB_RUN_ID+'-'+env.GITHUB_RUN_ATTEMPT;
  await command('docker',['--config',folder,'tag',local,tag]);await command('docker',['--config',folder,'push',tag],{timeout:180000});
  const uploaded=JSON.parse(await command('docker',['--config',folder,'image','inspect',tag]))[0];
  const refs=uploaded.RepoDigests.filter(ref=>ref.startsWith(imageRepository+'@'));assert.equal(refs.length,1);
  definition.reference=refs[0];definition.manifestDigest=refs[0].slice(imageRepository.length+1);checkImageCandidate(definition);
 });
 const raw=await authenticateImage({candidate:definition},env);const out=join(env.GITHUB_WORKSPACE,'.image-candidate');await mkdir(out,{recursive:true,mode:0o700});
 await writeFile(join(out,'candidate.json'),JSON.stringify(definition,null,2)+'\n',{mode:0o600});await writeFile(join(out,'manifest.json'),raw,{mode:0o600});
}
async function main(){
 const mode=process.argv[2];process.umask(0o077);
 try{
  assert.ok(['validate-request-shape','validate-request','validate-source-request','check-build','publish','verify'].includes(mode));
  if(mode==='validate-source-request'){checkNoImageRequest(process.env);console.log('IMAGE_REQUEST_SEPARATION: PASS');return;}
  if(mode==='validate-request-shape'){checkImageRequestShape(process.env);console.log('IMAGE_REQUEST_SHAPE: PASS');return;}
  checkImageRequest(process.env);
  if(mode==='check-build'){assert.equal(await command('git',['rev-parse','HEAD']),process.env.GITHUB_SHA);await checkBuildTree();}
  if(mode==='publish')await publish(process.env);
  if(mode==='verify'){
   const approval=await readImageArtifact(process.env);await authenticateImage(approval,process.env);
   await writeFile(join(process.env.RUNNER_TEMP,'verified-image-candidate.json'),JSON.stringify(approval),{mode:0o600});
  }
  console.log('IMAGE_PIPELINE: PASS');
 }catch{console.error('IMAGE_PIPELINE: FAIL — no publication, mutation or recovery retry is authorized; reconcile state read-only.');process.exitCode=1;}
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)await main();
