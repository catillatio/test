import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {gzipSync} from 'node:zlib';

const nativeModules=new Set(['node:assert/strict','node:crypto','node:fs/promises']);
const imageModules=new Map([
 ['../environment.mjs','file:///app/deployment/environment.mjs'],
 ...['candidate.mjs','image-policy.mjs','protocol.mjs'].map(name=>['./'+name,'file:///app/deployment/release/'+name]),
]);
const moduleURL=source=>'data:text/javascript;base64,'+Buffer.from(source).toString('base64');

// Serialize the trusted repository modules, resolving imports of pre-existing
// runtime code against the retained image. No transferred file or external code
// loader is needed in Railway's separate pre-deploy container.
function placeModule(source,modules=new Map()){
 const declarations=source.match(/^import\b/gm)?.length??0;
 let resolved=0;
 const rewritten=source.replace(/^import (.+) from '([^']+)';$/gm,(_,binding,specifier)=>{
  const dist=specifier.match(/^\.\.\/\.\.\/dist\/([a-z-]+(?:\/[a-z-]+)*\.js)$/);
  const target=modules.get(specifier)??imageModules.get(specifier)??(dist?`file:///app/dist/${dist[1]}`:(nativeModules.has(specifier)?specifier:undefined));
  assert.ok(target,'Unexpected rollback guard dependency.');resolved++;
  return `import ${binding} from ${JSON.stringify(target)};`;
 });
 assert.equal(resolved,declarations,'Unsupported rollback guard import form.');
 return rewritten;
}

export async function prepareRollbackCommand(){
 const entries=await Promise.all(['rollback-proof.mjs','application-catalog.mjs','rehearsal-state.mjs','rollback-guard.mjs']
  .map(async name=>[name,await readFile(new URL('./'+name,import.meta.url),'utf8')]));
 const modules=new Map(entries.slice(0,-1).map(([name,source])=>['./'+name,moduleURL(placeModule(source))]));
 const guardSource=placeModule(entries.at(-1)[1],modules);
 assert.ok(Buffer.byteLength(guardSource)<=64*1024,'The rollback guard exceeds its decoded size budget.');
 const guardDigest=createHash('sha256').update(guardSource).digest('hex');
 const encoded=gzipSync(guardSource,{level:9}).toString('base64');
 const script='import{createHash}from"node:crypto";import{gunzipSync}from"node:zlib";try{const bytes=gunzipSync(Buffer.from("'+encoded+'","base64"),{maxOutputLength:65536});'
  +'const guard=await import("data:text/javascript;base64,"+bytes.toString("base64"));'
  +'await guard.runRollbackGuard(createHash("sha256").update(bytes).digest("hex"));'
  +'}catch{console.error("Read-only code rollback admission failed.");process.exit(1);}';
 // The bootstrap is one literal argv token with either direct execution or
 // shell tokenization. The provider does not have to interpret shell quotes.
 const argument=encodeURIComponent(script).replace(/[!'()*]/g,char=>'%'+char.charCodeAt(0).toString(16).toUpperCase());
 assert.match(argument,/^[A-Za-z0-9._~%-]+$/);
 const command=`node --import=data:text/javascript,${argument} --input-type=module -e 0`;
 assert.ok(Buffer.byteLength(command)<24_000,'The inline rollback command exceeds its size budget.');
 return {command,guardDigest};
}
