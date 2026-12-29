import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {sha} from './protocol.mjs';

const stylesheets=/^knights-reforged\/public\/[a-z0-9][a-z0-9-]*\.css$/;
// Keep the migration and read-only pre-deploy assertion import graphs out of
// the routine lane, even when their modules also expose gameplay helpers.
const gameplayModules=new Set(['battle-reward-notes','combat','healing']);
const gameplayScripts=new Set([
 'bounties','experience','interface','land','player-experience','realm','sound','status',
]);
const gameplayViews=new Set([
 'achievements','armory','army','battle','champions','home','land','quests','report','tutorial',
 'partials/achievement-emblem','partials/army-roster','partials/attack-again',
 'partials/battle-equipment','partials/battle-used-items','partials/calling',
 'partials/class-silhouette','partials/equipment-preview','partials/guide-hint',
 'partials/land-review-art','partials/outcome','partials/profile-land',
 'partials/recent-rivals','partials/resources','partials/rivalry',
]);
const gameplayTests=new Set([
 'land-client.test.mjs','land-rules.test.ts','phase49-interface.test.ts',
 'phase491-reports.test.ts','phase51a-interface.test.ts','phase51c-interface.test.ts',
 'phase6-browser.test.mjs','phase6-combat.test.ts','rendering.test.ts',
]);
const ordinaryChange=/^:100644 100644 ([a-f0-9]{40}) ([a-f0-9]{40}) M$/;
const zeroOid='0'.repeat(40);
const canonicalPath=/^[A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.-]*)*$/;
const docs=/^knights-reforged\/docs\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.md$/;

function moduleName(path,directory,extension){
 const prefix='knights-reforged/'+directory+'/';
 if(path.startsWith(prefix)&&path.endsWith(extension))return path.slice(prefix.length,path.length-extension.length);
}

function classifyPath(path){
 if(stylesheets.test(path))return 'presentation';
 if(gameplayModules.has(moduleName(path,'src','.ts'))||gameplayScripts.has(moduleName(path,'public','.js'))||
    gameplayViews.has(moduleName(path,'views','.ejs')))return 'compatible';
 if(docs.test(path)||gameplayTests.has(moduleName(path,'tests','')))return 'adjunct';
 throw new Error('Changed path requires the full release lane.');
}

// This bounds which changes can be considered for review. It neither evaluates
// write semantics nor proves that both images can read the persisted data.
export function inspectApplicationChange(raw,baselineSha,candidateSha){
 assert.match(baselineSha,sha);
 assert.match(candidateSha,sha);
 assert.notEqual(baselineSha,candidateSha,'Review requires two distinct commit identities.');
 assert.ok(Buffer.isBuffer(raw)&&raw.length>0&&raw.length<=64*1024,'Invalid application change size.');
 const fields=raw.toString('latin1').split('\0');
 assert.equal(fields.pop(),'','Invalid application change framing.');
 assert.ok(fields.length>0&&fields.length%2===0&&fields.length<=128,'Invalid application change count.');
 const paths=new Set();
 const tiers=new Set();
 for(let i=0;i<fields.length;i+=2){
  const entry=ordinaryChange.exec(fields[i]);
  assert.ok(entry&&entry[1]!==entry[2]&&entry[1]!==zeroOid&&entry[2]!==zeroOid,'Only modified regular Git blobs are eligible.');
  const path=fields[i+1];
  assert.ok(path.length<=256&&canonicalPath.test(path)&&!paths.has(path),'Invalid or duplicate changed path.');
  paths.add(path);
  tiers.add(classifyPath(path));
 }
 assert.ok(tiers.has('presentation')||tiers.has('compatible'),'No eligible application changes.');
 const digest=createHash('sha256').update(`kingdom-application-change-v1\0${baselineSha}\0${candidateSha}\0`).update(raw).digest('hex');
 return {digest,classification:tiers.has('compatible')?'compatible':'presentation',changedFiles:paths.size};
}
