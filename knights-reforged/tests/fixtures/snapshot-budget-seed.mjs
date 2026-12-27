// Synthetic history for the opt-in disposable PostgreSQL recovery benchmark.
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {fixtureUrl} from '../../scripts/ci/isolation.mjs';
import {createDatabase} from '../../dist/db.js';
import {migrate} from '../../dist/migrate.js';
import {initializePrivateAlpha} from '../../dist/development.js';

// December 20 table estimates aged by 7 and 21 days using the documented
// Dec 8–20 daily growth. These are fixture targets, not fresh production counts.
const history = {
 land_partial_settlements:[31_111_585,949_371],land_income_settlements:[11_496_544,197_838],
 battles:[71_827,1_552],maintenance_events:[3_010_011,61_305],
 economy_entries:[3_244_128,56_235],economy_transactions:[3_243_926,56_218],
 treasury_retained_events:[2_536_952,43_432],bot_finance_events:[1_265_434,21_645]
};

function profileCounts(profile){
 const days=profile==='growth'?21:7;
 const counts=Object.fromEntries(Object.entries(history).map(([name,[rows,rate]])=>[name,
  profile==='smoke'?250:Math.round((rows+days*rate)/1000)*1000]));
 counts.economy_entries=counts.economy_transactions;
 return counts;
}

export async function seedSnapshotBudgetFixture(value,profile,{continueCurrent=false}={}){
 const url=fixtureUrl(value);assert.match(url.pathname,/^\/kc_budget_[a-f0-9]{32}_restore_test$/);
 assert.ok(['smoke','current','growth'].includes(profile)&&(!continueCurrent||profile==='growth'));
 const counts=profileCounts(profile);
 const priorCounts=continueCurrent?profileCounts('current'):{};
 const db=createDatabase(url.href);
 try{
  const started=performance.now();
  if(!continueCurrent){
   await migrate(db,{through:'054_account_erasure.sql'});
   const env={NODE_ENV:'production',KINGDOM_PRIVATE_ALPHA:'1',KINGDOM_ALPHA_INITIALIZE:'INITIALIZE_EMPTY_PRIVATE_ALPHA',DATABASE_URL:'postgres://synthetic:synthetic@fixture.railway.internal/fixture',RAILWAY_SERVICE_ID:'11111111-1111-4111-8111-111111111111',RAILWAY_ENVIRONMENT_ID:'22222222-2222-4222-8222-222222222222',KINGDOM_DEV_PASSWORD:'SyntheticOnly!2026Readiness'};
   await initializePrivateAlpha(db,env);
  }
  const actors=(await db.query('SELECT character_id AS id FROM development_bots ORDER BY character_id')).rows.map(x=>x.id);
  const rule=(await db.query('SELECT id FROM rulesets ORDER BY id LIMIT 1')).rows[0].id;
  const holdings=profile==='smoke'?128:40_000;
  if(!continueCurrent)await db.query(`INSERT INTO land_holdings(id,character_id,property_id,property_name,ruleset_id,quantity,original_quantity,unit_price,hourly_income,hourly_upkeep,interval_seconds,acquired_at,accrued_through)
   SELECT md5('snapshot-holding-'||n)::uuid,($2::uuid[])[1+n%cardinality($2::uuid[])],'synthetic-lot','Synthetic lot',$3,1+n%21,1+n%21,100,120,20,3600,
    timestamp '2026-01-01',timestamp '2026-01-01'
   FROM generate_series(1,$1::int)n`,[holdings,actors,rule]);

  // Each battle combines deterministic, wide equipment histories selected from
  // a 32 MiB pool. This keeps TOAST, JSON encoding, and compression exercised
  // without spending most of the qualification generating random bytes.
  await db.query(`CREATE UNLOGGED TABLE snapshot_battle_blocks AS
   SELECT block,array_to_string(array_agg(md5(block||':'||piece) ORDER BY piece),'') AS payload
   FROM generate_series(0,8191) block CROSS JOIN generate_series(1,128) piece GROUP BY block`);
  await db.query('ALTER TABLE snapshot_battle_blocks ADD PRIMARY KEY (block)');

  // Seed in bounded transactions. Land receipts have monotonic timestamps and skew toward a subset of holdings.
  // The dated profiles use the same deterministic generation strategy. All ordinary indexes/FKs remain active.
  const landRows=`WITH rows AS (
    SELECT n,CASE WHEN n%5=0 THEN 1+n/$4::int%($4::int/2)+$4::int/2 ELSE 1+n%($4::int/2) END AS holding,
     timestamp '2026-01-01'+n::double precision*interval '1 second' AS at
    FROM generate_series($1::int,$2::int)n
   )`;
  for(const [table,statement,args,chunk] of [
   ['land_partial_settlements',landRows+` INSERT INTO land_partial_settlements(holding_id,period_start_at,period_end_at,quantity,gross_gold,upkeep_gold,net_gold,income_remainder,upkeep_remainder,reason,ruleset_id,created_at)
    SELECT md5('snapshot-holding-'||holding)::uuid,at,at+interval '1 hour',1+n%21,500+13*(n%553),n%163,500+13*(n%553)-n%163,
     (n::bigint*5381)%3600000,(n::bigint*739)%3600000,CASE WHEN n%101=0 THEN 'sale' ELSE 'shared_cycle' END,$3,at+interval '1 hour' FROM rows`,[rule,holdings]],
   ['land_income_settlements',landRows+` INSERT INTO land_income_settlements(holding_id,period_start_at,period_end_at,interval_count,gross_gold,upkeep_gold,net_gold,created_at)
    SELECT md5('snapshot-holding-'||holding)::uuid,at,at+interval '1 hour',1+n%18,500+13*(n%553),n%163,500+13*(n%553)-n%163,at+interval '1 hour'
    FROM rows WHERE $3::text<>''`,[rule,holdings]],
   ['economy_transactions',`INSERT INTO economy_transactions(id,command_id,reason,ruleset_id,created_at)
    SELECT md5('snapshot-tx-'||n)::uuid,md5('snapshot-cmd-'||n)::uuid,'synthetic_snapshot_fixture',$3,timestamp '2026-01-01'+n*interval '1 millisecond'
    FROM generate_series($1::int,$2::int)n`,[rule]],
   ['economy_entries',`INSERT INTO economy_entries(id,transaction_id,character_id,amount,balance_after)
    SELECT md5('snapshot-entry-'||n)::uuid,md5('snapshot-tx-'||n)::uuid,($3::uuid[])[1+n%cardinality($3::uuid[])],1,n
    FROM generate_series($1::int,$2::int)n`,[actors]],
   ['treasury_retained_events',`INSERT INTO treasury_retained_events(id,character_id,amount,balance_after,reason,command_id,created_at)
    SELECT md5('snapshot-retained-'||n)::uuid,($3::uuid[])[1+n%cardinality($3::uuid[])],1,n,'synthetic_snapshot_fixture',
     md5('snapshot-retained-cmd-'||n)::uuid,timestamp '2026-01-01'+n*interval '1 millisecond'
    FROM generate_series($1::int,$2::int)n`,[actors]],
   ['maintenance_events',`INSERT INTO maintenance_events(id,character_id,reason,period_start_at,period_end_at,charged_gold,waived_gold,reserve_after,arrears_after,command_id)
    SELECT md5('snapshot-maintenance-'||n)::uuid,($3::uuid[])[1+n%cardinality($3::uuid[])],'synthetic_fixture',at,at+interval '1 hour',
     n%900,n%9,n%90000,n%42,md5('snapshot-maintenance-cmd-'||n)::uuid
    FROM generate_series($1::int,$2::int)n CROSS JOIN LATERAL (SELECT timestamp '2026-01-01'+n*interval '1 second' AS at)s`,[actors]],
   ['bot_finance_events',`INSERT INTO bot_finance_events(character_id,boundary_at,gold_charged,status,ruleset_id,created_at)
    SELECT ($3::uuid[])[1+n%cardinality($3::uuid[])],at,n%1300,CASE WHEN n%5=0 THEN 'waiting' ELSE 'funded' END,$4,at+interval '1 second'
    FROM generate_series($1::int,$2::int)n CROSS JOIN LATERAL (SELECT timestamp '2026-01-01'+n*interval '1 second' AS at)s`,[actors,rule]],
   ['battles',`INSERT INTO battles(id,attacker_id,defender_id,ruleset_id,outcome,snapshot,result,created_at)
    SELECT md5('snapshot-battle-'||n)::uuid,($3::uuid[])[1+n%cardinality($3::uuid[])],
     ($3::uuid[])[1+(n+1)%cardinality($3::uuid[])],$4,'attacker_win',
     jsonb_build_object('army',n%500,'equipment',(
      SELECT jsonb_agg(jsonb_build_object('id',g,'history',(
       SELECT payload FROM snapshot_battle_blocks WHERE block=(n::bigint*19937+g*3571+n/19)%8192
      )) ORDER BY g) FROM generate_series(1,16+n%7) g
     )),
     jsonb_build_object('loot',n*3,'xp',n%100,'damage',n%1000,'history',md5('history-'||n)),
     timestamp '2026-01-01'+n*interval '1 second'
    FROM generate_series($1::int,$2::int)n`,[actors,rule],1000]
  ]){
   const at=performance.now();
   for(let first=(priorCounts[table]??0)+1;first<=counts[table];first+=chunk??250_000){
    await db.query(statement,[first,Math.min(first+(chunk??250_000)-1,counts[table]),...args]);
   }
   await db.query('ANALYZE '+table);
   console.error(JSON.stringify({seeded:table,rows:counts[table],seconds:(performance.now()-at)/1000}));
  }
  await db.query('DROP TABLE snapshot_battle_blocks');
  return {profile,continuedCurrentFixture:continueCurrent,targetHistoryRows:counts,seedMs:performance.now()-started,
   databaseBytes:Number((await db.query('SELECT pg_database_size(current_database()) AS bytes')).rows[0].bytes),
   tables:(await db.query("SELECT c.relname,c.reltuples,pg_total_relation_size(c.oid)::text AS bytes FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=ANY($1::text[]) ORDER BY c.relname",[Object.keys(counts)])).rows};
 }finally{await db.end();}
}
