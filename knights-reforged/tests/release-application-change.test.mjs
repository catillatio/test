import assert from 'node:assert/strict';
import test from 'node:test';
import {inspectApplicationChange} from '../deployment/release/application-change.mjs';

const baseline='a'.repeat(40),candidate='b'.repeat(40),firstBlob='1'.repeat(40),secondBlob='2'.repeat(40);
const style='knights-reforged/public/realm-theme.css';
const command='knights-reforged/src/healing.ts';
const companionTest='knights-reforged/tests/phase6-combat.test.ts';
const docs='knights-reforged/docs/development/CURRENT.md';
const row=(path,header=`:100644 100644 ${firstBlob} ${secondBlob} M`)=>`${header}\0${path}\0`;
const inspect=(...changes)=>inspectApplicationChange(Buffer.from(changes.join('')),baseline,candidate);

test('classifies a presentation change and includes only reviewed test and docs adjuncts',()=>{
 const result=inspect(row(style),row(companionTest),row(docs));
 assert.equal(result.classification,'presentation');
 assert.equal(result.changedFiles,3);
 assert.throws(()=>inspect(row(companionTest),row(docs)),/No eligible/);
});

test('reviewed gameplay modules, browser code and rendering changes require the compatible review',()=>{
 for(const path of [command,'knights-reforged/src/combat.ts','knights-reforged/public/land.js','knights-reforged/views/army.ejs']){
  assert.equal(inspect(row(style),row(path)).classification,'compatible');
 }
});

test('changes to either commit, a blob, or an adjunct invalidate the observed diff digest',()=>{
 const original=Buffer.from(row(style));
 const accepted=inspectApplicationChange(original,baseline,candidate);
 assert.match(accepted.digest,/^[a-f0-9]{64}$/);
 for(const changed of [
  inspectApplicationChange(original,'c'.repeat(40),candidate),
  inspectApplicationChange(original,baseline,'c'.repeat(40)),
  inspect(row(style,`:100644 100644 ${firstBlob} ${'3'.repeat(40)} M`)),
  inspect(row(style),row(docs)),
 ])assert.notEqual(changed.digest,accepted.digest);
 assert.throws(()=>inspectApplicationChange(original,baseline,baseline));
});

test('unknown, security, privacy, financial, migration, ruleset and delivery changes hold the entire delta',()=>{
 for(const protectedPath of [
  'knights-reforged/src/new-feature.ts','knights-reforged/src/auth.ts',
  'knights-reforged/src/privacy/gate.ts','knights-reforged/src/payment.ts',
  'knights-reforged/src/economy.ts','knights-reforged/src/server.ts',
  'knights-reforged/src/app.ts','knights-reforged/src/commands.ts','knights-reforged/src/game.ts',
  'knights-reforged/src/land-rules.ts','knights-reforged/src/rival-recommendations.ts',
  'knights-reforged/views/partials/command-fields.ejs','knights-reforged/public/password-reset.js',
  'knights-reforged/views/password-reset.ejs','knights-reforged/migrations/055_review.sql',
  'knights-reforged/rulesets/alpha-0.3/rules.json','knights-reforged/Dockerfile',
  'knights-reforged/package-lock.json','knights-reforged/deployment/migrate.mjs',
  'knights-reforged/tests/release-image-policy.test.mjs','knights-reforged/tests/ci-plan.test.mjs',
  'knights-reforged/scripts/ci/test-manifest.json','.github/workflows/production-release.yml',
 ])assert.throws(()=>inspect(row(style),row(protectedPath)),/requires the full release lane|Invalid or duplicate/);
});

test('accepts neither unusual Git entries, deletions, additions and mode changes nor malformed input',()=>{
 for(const header of [
  `:100644 100755 ${firstBlob} ${secondBlob} M`,`:120000 120000 ${firstBlob} ${secondBlob} M`,
  `:160000 160000 ${firstBlob} ${secondBlob} M`,`:100644 100644 ${firstBlob} ${secondBlob} R100`,
  `:000000 100644 ${'0'.repeat(40)} ${secondBlob} A`,`:100644 000000 ${firstBlob} ${'0'.repeat(40)} D`,
  `:100644 100644 ${firstBlob} ${firstBlob} M`,`:100644 100644 1234 5678 M`,
 ])assert.throws(()=>inspect(row(style,header)),/Only modified regular/);
 for(const path of [
  `/${style}`,`${style}\n`,`knights-reforged/public/../realm-theme.css`,
  `knights-reforged/public/réalm-theme.css`,`knights-reforged/public/realm-theme.css\\ignored`,
 ])assert.throws(()=>inspect(row(path)),/Invalid or duplicate|requires the full release lane/);
 assert.throws(()=>inspect(row(style),row(style)),/duplicate/);
 assert.throws(()=>inspect(row(style).slice(0,-1)),/framing/);
 assert.throws(()=>inspect(''),/size/);
 assert.throws(()=>inspect('x'.repeat(64*1024+1)),/size/);
 assert.throws(()=>inspect(...Array.from({length:65},(_,index)=>row(`knights-reforged/public/a${index}.css`))),/count/);
});
