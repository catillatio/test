import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {alpha, levelRequirement, MAX_LEVEL} from '../src/alpha-rules.js';
import {attemptBotDuel, duelCandidates, duelWindow, livingCombat} from '../src/bot-combat.js';
import {transaction, type Sql} from '../src/db.js';
import {provisionBots} from '../src/development.js';
import {ledger} from '../src/economy.js';
import {awardMilestones, grantExperience} from '../src/progression.js';
import {progressionRequirement} from '../src/progression-policy.js';
import {syntheticCutover} from './level100-e2b-fixture.js';
import {realm, testDatabaseUrl} from './helpers.js';

const now=new Date('2054-06-01T00:00:00Z');
const options={skip:!testDatabaseUrl};
const xpAt=(level:number)=>Array.from({length:level-1},(_,i)=>levelRequirement(i+1)).reduce((sum,n)=>sum+n,0);
async function savedProgress(db:Sql,id:string){
  return (await db.query('SELECT xp, attained_level AS level, level_xp AS progress, skill_points AS points FROM characters WHERE id=$1',[id])).rows[0]!;
}

test('quest retries award only the XP needed for 101, and capped quests still pay gold and grant loot',options,async()=>{
  const r=await realm({isolated:true,clock:()=>now});
  try {
    const player=await r.player('Quest at the Summit');
    await r.prepare(player,5000,xpAt(MAX_LEVEL)-2);
    await r.ok(player,'/api/v1/quests/search-ruins/equipment');
    const before=await r.me(player);
    assert.equal(before.level,100);
    assert.equal(before.xpToNext,2);

    const key=randomUUID(), patrol='/api/v1/quests/border-patrol/runs';
    const [first,repeated]=await Promise.all([r.ok(player,patrol,{},key),r.ok(player,patrol,{},key)]);
    assert.deepEqual(first.data,repeated.data);
    assert.equal(first.data.xp,2);
    assert.equal(first.data.levelGained,1);
    assert.equal(first.state.level,101);
    assert.equal(first.state.xp,before.xp+2);
    assert.equal(first.state.levelXp,0);
    assert.equal(first.state.gold,before.gold+first.data.gold);

    const lootKey=randomUUID();
    const capped=await r.ok(player,'/api/v1/quests/search-ruins/runs',{},lootKey);
    assert.equal(capped.data.xp,0);
    assert.equal(capped.data.levelGained,0);
    assert.equal(capped.data.loot,'Watchtower Map');
    assert.ok(capped.data.gold>0);
    assert.equal(capped.state.gold,first.state.gold+capped.data.gold);
    assert.equal(capped.state.mana,first.state.mana-capped.data.mana);
    assert.equal(capped.state.questsCompleted,before.questsCompleted+2);
    assert.equal(capped.state.xp,xpAt(101));
    assert.equal(capped.state.skillPoints,first.state.skillPoints);
    assert.equal(capped.state.nextUnlock,null);
    const runs=(await r.db.query('SELECT xp_reward, gold_reward FROM quest_runs WHERE character_id=$1 ORDER BY quest_id',[player.id])).rows;
    assert.deepEqual(runs,[{xp_reward:2,gold_reward:first.data.gold},{xp_reward:0,gold_reward:capped.data.gold}]);
    const awards=(await r.db.query("SELECT points FROM progression_awards WHERE character_id=$1 AND award_id='level-through-101'",[player.id])).rows;
    assert.deepEqual(awards,[{points:alpha.progression.pointsPerLevel}]);

    for(const url of ['/game/home','/game/profile?tab=skills','/game/quests?command='+lootKey,'/game/achievements']){
      const page=await r.app.inject({url,headers:{cookie:player.cookie}});
      assert.equal(page.statusCode,200,url);
      assert.match(page.body,/MAX LEVEL/);
      assert.doesNotMatch(page.body,/Experience till next level|XP (?:to|until) (?:the |your )?next level|<progress[^>]+data-(?:xp-meter|next-level-meter)|Level 102|no hard level cap/);
      if(url==='/game/achievements')assert.match(page.body,/maximum character level is 101/);
    }
  } finally {await r.close();}
});

test('concurrent epoch-aware XP awards preserve the frozen boundary and commit one capped gain',options,async()=>{
  const r=await realm({isolated:true,clock:()=>now});
  try {
    const player=await r.player('Epoch Summit');
    await r.prepare(player,0,xpAt(100)-2);
    await syntheticCutover(r.db,false);
    const before=await savedProgress(r.db,player.id);
    const epochSql='SELECT * FROM character_progression_epochs WHERE character_id=$1';
    const epochBefore=(await r.db.query(epochSql,[player.id])).rows;
    assert.equal(epochBefore[0]!.boundary_level,99);
    const awarded=2+progressionRequirement(100,'xp-post50-150-1');
    const results=await Promise.all([1,2,3].map(()=>transaction(r.db,sql=>grantExperience(sql,player.id,1000000,now))));
    assert.deepEqual(results.map(result=>result.xpAwarded).sort((a,b)=>a-b),[0,0,awarded]);
    assert.ok(results.every(result=>result.level===MAX_LEVEL&&result.progress===0));
    assert.equal(results.reduce((sum,result)=>sum+result.gained,0),2);
    const points=2*alpha.progression.pointsPerLevel;
    assert.deepEqual(await savedProgress(r.db,player.id),{xp:before.xp+awarded,level:101,progress:0,points:before.points+points});
    assert.deepEqual((await r.db.query(epochSql,[player.id])).rows,epochBefore);
    assert.deepEqual((await r.db.query("SELECT points FROM progression_awards WHERE character_id=$1 AND award_id='level-through-101'",[player.id])).rows,[{points}]);
  } finally {await r.close();}
});

test('capped human combat keeps attacking loot and suppresses attacking and defensive XP',options,async()=>{
  const r=await realm({isolated:true,clock:()=>now});
  try {
    const winner=await r.player('Summit Champion'), rival=await r.player('Summit Rival');
    await r.prepare(winner,50000,xpAt(101));
    await r.prepare(rival,10000,xpAt(100));
    await r.legacyArmy(winner,2);
    await r.ok(winner,'/api/v1/inventory/purchases',{itemId:'eclipse-citadel-plate',quantity:2});
    const before=await r.me(winner), other=await r.me(rival);
    const {variation}=alpha.combat;
    assert.ok(before.attack*(100-variation)>other.defense*(100+variation));
    assert.ok(before.defense*(100-variation)>other.attack*(100+variation));

    const key=randomUUID();
    const fight=await r.ok(winner,'/api/v1/battles',{targetCharacterId:rival.id},key);
    const replay=await r.ok(winner,'/api/v1/battles',{targetCharacterId:rival.id},key);
    assert.equal(replay.battleId,fight.battleId);
    assert.equal(replay.state.gold,fight.state.gold);
    const attack=(await r.db.query('SELECT result FROM battles WHERE id=$1',[fight.battleId])).rows[0]!.result;
    assert.equal(attack.outcome,'attacker_win');
    assert.ok(attack.xpDetails.amount>0);
    assert.equal(attack.attackerXp,0);
    assert.equal(attack.levelGained,0);
    assert.ok(attack.loot>0);
    assert.ok(fight.data.newAchievements.includes('victories-1'));
    assert.equal(fight.state.gold,before.gold+attack.loot);
    assert.equal((await r.me(rival)).gold,other.gold-attack.loot);
    const report=await r.app.inject({url:'/game/battles/'+fight.battleId,headers:{cookie:winner.cookie}});
    assert.equal(report.statusCode,200);
    assert.match(report.body,/MAX LEVEL/);
    assert.doesNotMatch(report.body,/<progress[^>]+data-next-level-meter|Level 102/);

    await r.db.query('UPDATE characters SET health=max_health WHERE id=ANY($1::uuid[])',[[winner.id,rival.id]]);
    const counter=await r.ok(rival,'/api/v1/battles',{targetCharacterId:winner.id});
    const defense=(await r.db.query('SELECT result FROM battles WHERE id=$1',[counter.battleId])).rows[0]!.result;
    assert.equal(defense.outcome,'defender_win');
    assert.ok(defense.defenderXpDetails.amount>0);
    assert.equal(defense.defenderXp,0);
    assert.equal(defense.defenderLevelGained,0);
    assert.equal((await r.me(winner)).xp,before.xp);
  } finally {await r.close();}
});

test('scheduled NPC victories reach 101 and subsequent victories keep loot but award zero XP',options,async()=>{
  let at=now;
  const r=await realm({isolated:true,developmentBotsEnabled:true,clock:()=>at});
  try {
    await provisionBots(r.db,{nodeEnv:'test',allowProvisioning:true});
    const bots=(await r.db.query('SELECT c.id, c.attained_level, b.tier FROM development_bots b JOIN characters c ON c.id=b.character_id')).rows;
    const winner=bots.find(bot=>bot.attained_level===5&&bot.tier==='elite')!.id;
    const rival=bots.find(bot=>bot.attained_level===5&&bot.tier==='green')!.id;
    await transaction(r.db,async sql=>{
      const winnerXp=(await savedProgress(sql,winner)).xp;
      const rivalXp=(await savedProgress(sql,rival)).xp;
      await grantExperience(sql,winner,xpAt(101)-1-winnerXp,at);
      await grantExperience(sql,rival,xpAt(100)-rivalXp,at);
      await ledger(sql,null,'test_fixture',[{characterId:rival,amount:10000}],alpha.id);
      await awardMilestones(sql,winner);
    });
    const before=await savedProgress(r.db,winner);
    const ids=bots.map(bot=>String(bot.id));
    let window=duelWindow(at);
    for(const expected of [1,0]){
      const end=window+livingCombat.slotsPerDecision*30;
      while(window<end&&!duelCandidates(ids,window).includes(winner))window++;
      assert.ok(window<end,'the fixture NPC must have a scheduled slot');
      at=new Date(window*livingCombat.intervalMs+1000);
      const duel=await attemptBotDuel(r.db,true,winner,window,rival);
      assert.equal(duel.status,'battled',duel.reason);
      const battle=(await r.db.query('SELECT snapshot, result FROM battles WHERE id=$1',[duel.battleId])).rows[0]!;
      const {attacker,defender}=battle.snapshot;
      assert.ok(attacker.attack*(100-alpha.combat.variation)>defender.defense*(100+alpha.combat.variation));
      assert.equal(battle.result.outcome,'attacker_win');
      assert.ok(battle.result.xpDetails.amount>0);
      assert.equal(battle.result.attackerXp,expected);
      assert.equal(battle.result.levelGained,expected);
      assert.ok(battle.result.loot>0);
      window++;
    }
    assert.deepEqual(await savedProgress(r.db,winner),{xp:before.xp+1,level:101,progress:0,points:before.points+alpha.progression.pointsPerLevel+1});
    assert.deepEqual((await r.db.query("SELECT points FROM progression_awards WHERE character_id=$1 AND award_id='level-through-101'",[winner])).rows,[{points:alpha.progression.pointsPerLevel}]);
  } finally {await r.close();}
});

test('historical above-cap characters keep levels, in-level XP, skill points, and progression history',options,async()=>{
  const r=await realm({isolated:true,clock:()=>now});
  try {
    const player=await r.player('Historical Summit');
    await r.prepare(player,0,xpAt(100));
    // This disposable row represents progression written before the cap existed.
    await r.db.query('UPDATE characters SET attained_level=104, level_xp=27, xp=$2, skill_points=41 WHERE id=$1',[player.id,xpAt(104)+27]);
    const before=await savedProgress(r.db,player.id);
    const awardSql='SELECT award_id, points FROM progression_awards WHERE character_id=$1 ORDER BY award_id';
    const awards=(await r.db.query(awardSql,[player.id])).rows;
    assert.deepEqual(await transaction(r.db,sql=>grantExperience(sql,player.id,5000,now)),{level:104,progress:27,points:0,gained:0,xpAwarded:0});
    assert.deepEqual(await savedProgress(r.db,player.id),before);
    assert.deepEqual((await r.db.query(awardSql,[player.id])).rows,awards);
    const state=await r.me(player);
    assert.equal(state.level,104);
    assert.equal(state.xp,before.xp);
    assert.equal(state.levelXp,27);
    assert.equal(state.skillPoints,41);
    assert.equal(state.levelRequirement,0);
    assert.equal(state.xpToNext,0);
  } finally {await r.close();}
});
