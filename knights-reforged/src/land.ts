import { randomUUID } from 'node:crypto';
import {progressionEconomy} from './progression-economy-rules.js';
import { type Sql } from './db.js';
import { GameError } from './errors.js';
import { ledger, recordRetained } from './economy.js';
import { landRules, landCreditAmount, type LandProperty } from './land-rules.js';

export interface HoldingRow {
  id: string; character_id: string; property_id: string; property_name: string; ruleset_id: string;
  quantity: number; unit_price: number; hourly_income: number; hourly_upkeep: number;
  interval_seconds: number; acquired_at: Date; accrued_through: Date; income_remainder?:string;upkeep_remainder?:string;
}
export interface LandState {
  rulesetId: string; provisional: true; paymentIntervalSeconds: number;
  hourlyIncome: number; hourlyUpkeep: number; netHourlyIncome: number;
  nextPaymentAt: string | null; pendingGold: string; nextPropertyPaymentGold?:string;nextPropertyGrossGold?:string;nextPropertyUpkeepGold?:string;partialNextPayment?:boolean;paymentPolicy?:string;
  properties: (LandProperty & { owned: number; remaining: number; maxPurchase: number; maxAffordable: number })[];
  holdings: { id: string; propertyId: string; name: string; quantity: number;
    hourlyIncome: number; hourlyUpkeep: number; nextPaymentAt: string; rulesetId: string }[];
}

async function holdings(sql: Sql, characterId: string, lock = false) {
  return (await sql.query<HoldingRow>(`SELECT * FROM land_holdings WHERE character_id=$1 AND quantity>0
    ORDER BY acquired_at,id${lock ? ' FOR UPDATE' : ''}`, [characterId])).rows;
}

// Must be called after locking the character row. Both state reads and every
// gameplay command use this path, including settlement of an offline defender.
// Each lot keeps its original full/partial settlement row and exact numerator
// remainders. Only SQL round trips are batched; no history is aggregated.
function holdingAccrual(batch:HoldingRow,through:Date,reason:'shared_cycle'|'sale'){
 const elapsed=+through-+new Date(batch.accrued_through);
 if(elapsed<=0)return null;
 const ms=BigInt(elapsed),denominator=3600000n;
 // Net and upkeep retain separate exact numerator remainders; gross is their sum.
 const netNumerator=BigInt(batch.hourly_income-batch.hourly_upkeep)*BigInt(batch.quantity)*ms+BigInt(batch.income_remainder??0);
 const upkeepNumerator=BigInt(batch.hourly_upkeep)*BigInt(batch.quantity)*ms+BigInt(batch.upkeep_remainder??0);
 const net=netNumerator/denominator,upkeep=upkeepNumerator/denominator;
 return {holding_id:batch.id,period_start_at:batch.accrued_through,period_end_at:through,quantity:batch.quantity,
  interval_count:elapsed%3600000===0&&!BigInt(batch.income_remainder??0)&&!BigInt(batch.upkeep_remainder??0)&&reason==='shared_cycle'?elapsed/3600000:null,
  gross_gold:(net+upkeep).toString(),upkeep_gold:upkeep.toString(),net_gold:net.toString(),
  income_remainder:(netNumerator%denominator).toString(),upkeep_remainder:(upkeepNumerator%denominator).toString(),reason,ruleset_id:progressionEconomy.id};
}
async function accrueHoldings(sql:Sql,batches:HoldingRow[],through:Date,reason:'shared_cycle'|'sale'){
 let generated=0n;
 // Bounded payloads also support legacy realms with many separate paid lots.
 for(let offset=0;offset<batches.length;offset+=250){
  const rows=batches.slice(offset,offset+250).map(b=>holdingAccrual(b,through,reason)).filter(r=>r!==null);
  if(!rows.length)continue;
  const full=rows.filter(r=>r.interval_count!==null),partial=rows.filter(r=>r.interval_count===null);
  if(full.length)await sql.query(`INSERT INTO land_income_settlements(holding_id,period_start_at,period_end_at,interval_count,gross_gold,upkeep_gold,net_gold)
   SELECT holding_id,period_start_at,period_end_at,interval_count,gross_gold,upkeep_gold,net_gold FROM jsonb_to_recordset($1::jsonb)
   AS a(holding_id uuid,period_start_at timestamptz,period_end_at timestamptz,interval_count bigint,gross_gold numeric,upkeep_gold numeric,net_gold numeric)`,[JSON.stringify(full)]);
  if(partial.length)await sql.query(`INSERT INTO land_partial_settlements(holding_id,period_start_at,period_end_at,quantity,gross_gold,upkeep_gold,net_gold,income_remainder,upkeep_remainder,reason,ruleset_id)
   SELECT holding_id,period_start_at,period_end_at,quantity,gross_gold,upkeep_gold,net_gold,income_remainder,upkeep_remainder,reason,ruleset_id FROM jsonb_to_recordset($1::jsonb)
   AS a(holding_id uuid,period_start_at timestamptz,period_end_at timestamptz,quantity integer,gross_gold numeric,upkeep_gold numeric,net_gold numeric,income_remainder bigint,upkeep_remainder bigint,reason text,ruleset_id text)`,[JSON.stringify(partial)]);
  const updated=await sql.query(`UPDATE land_holdings h SET accrued_through=a.period_end_at,income_remainder=a.income_remainder,upkeep_remainder=a.upkeep_remainder
   FROM jsonb_to_recordset($1::jsonb) AS a(holding_id uuid,period_end_at timestamptz,income_remainder bigint,upkeep_remainder bigint)
   WHERE h.id=a.holding_id`,[JSON.stringify(rows)]);
  if(updated.rowCount!==rows.length)throw new Error('Land settlement cursor mismatch.');
  for(const row of rows)generated+=BigInt(row.net_gold);
 }
 return generated;
}
export async function accrueHolding(sql:Sql,batch:HoldingRow,through:Date,reason:'shared_cycle'|'sale'){
 return accrueHoldings(sql,[batch],through,reason);
}

export async function settleLand(sql: Sql, characterId: string, now: Date, rulesetId = progressionEconomy.id): Promise<boolean> {
  await sql.query('INSERT INTO land_accounts(character_id) VALUES($1) ON CONFLICT DO NOTHING', [characterId]);
  const readCycle = async () => (await sql.query<{ next_payment_at: Date }>(
    'SELECT next_payment_at FROM income_cycles WHERE character_id=$1 FOR UPDATE', [characterId])).rows[0];
  let cycle = await readCycle();
  let batches: HoldingRow[] | undefined;
  if (!cycle) {
    // Adopt the earliest unpaid boundary for legacy portfolios.
    batches = await holdings(sql, characterId, true);
    if (batches.length) {
      const nextPayment = new Date(Math.min(...batches.map(batch => +new Date(batch.accrued_through))) + 3600000);
      await sql.query(`INSERT INTO income_cycles(character_id,next_payment_at)
        VALUES($1,$2) ON CONFLICT DO NOTHING`, [characterId, nextPayment]);
      cycle = await readCycle();
    }
  }
  let generated=0n,settled=false;
  if(cycle&&+new Date(cycle.next_payment_at)<=+now){
    batches ??= await holdings(sql, characterId, true);
    const due=+new Date(cycle.next_payment_at);
    const through=new Date(due+Math.floor((+now-due)/3600000)*3600000);
    generated=await accrueHoldings(sql,batches,through,'shared_cycle');
    settled=batches.some(batch=>+through>+new Date(batch.accrued_through));
    await sql.query('UPDATE income_cycles SET next_payment_at=$2 WHERE character_id=$1',[characterId,new Date(+through+3600000)]);
  }
  const account = (generated
    ? await sql.query(`UPDATE land_accounts SET pending_gold=pending_gold+$2::numeric
      WHERE character_id=$1 RETURNING pending_gold`, [characterId, generated.toString()])
    : await sql.query('SELECT pending_gold FROM land_accounts WHERE character_id=$1 FOR UPDATE', [characterId])).rows[0]!;
  if (generated) await recordRetained(sql,characterId,generated,'land_income');
  const wallet = (await sql.query('SELECT balance FROM wallets WHERE character_id=$1', [characterId])).rows[0]!;
  const credited = landCreditAmount(wallet.balance, BigInt(account.pending_gold));
  if (credited) {
    await ledger(sql, null, 'land_income', [{ characterId, amount: credited }], rulesetId);
    await sql.query('UPDATE land_accounts SET pending_gold=pending_gold-$2::numeric WHERE character_id=$1', [characterId, credited]);
    await recordRetained(sql,characterId,-BigInt(credited),'treasury_release');
  }
  return settled || credited > 0;
}

export async function getLandState(sql: Sql, characterId: string, gold: number): Promise<LandState> {
  const batches = await holdings(sql, characterId);
  const cycle=(await sql.query('SELECT next_payment_at FROM income_cycles WHERE character_id=$1',[characterId])).rows[0];
  const nextPaymentAt=cycle?new Date(cycle.next_payment_at).toISOString():null;
  let nextPropertyPaymentGold=0n,nextPropertyUpkeepGold=0n,partialNextPayment=false;
  const owned = new Map<string, number>();
  let hourlyIncome = 0; let hourlyUpkeep = 0;
  const rows = batches.map(batch => {
    owned.set(batch.property_id, (owned.get(batch.property_id) ?? 0) + batch.quantity);
    hourlyIncome += batch.quantity * batch.hourly_income;
    hourlyUpkeep += batch.quantity * batch.hourly_upkeep;
    if(nextPaymentAt){const ms=Math.max(0,+new Date(nextPaymentAt)-+new Date(batch.accrued_through));
      nextPropertyPaymentGold+=(BigInt(batch.hourly_income-batch.hourly_upkeep)*BigInt(batch.quantity)*BigInt(ms)+BigInt(batch.income_remainder??0))/3600000n;
      nextPropertyUpkeepGold+=(BigInt(batch.hourly_upkeep)*BigInt(batch.quantity)*BigInt(ms)+BigInt(batch.upkeep_remainder??0))/3600000n;
      partialNextPayment ||= ms<3600000;}
    return { id: batch.id, propertyId: batch.property_id, name: batch.property_name, quantity: batch.quantity,
      hourlyIncome: batch.quantity * batch.hourly_income, hourlyUpkeep: batch.quantity * batch.hourly_upkeep,
      nextPaymentAt: nextPaymentAt??new Date(new Date(batch.accrued_through).getTime()+3600000).toISOString(),
      rulesetId: batch.ruleset_id };
  });
  const account = (await sql.query('SELECT pending_gold FROM land_accounts WHERE character_id=$1', [characterId])).rows[0];
  return { rulesetId: landRules.id, provisional: true, paymentIntervalSeconds: landRules.paymentIntervalSeconds,
    hourlyIncome, hourlyUpkeep, netHourlyIncome: hourlyIncome - hourlyUpkeep,
    nextPaymentAt: rows.length?nextPaymentAt:null,nextPropertyPaymentGold:nextPropertyPaymentGold.toString(),nextPropertyGrossGold:(nextPropertyPaymentGold+nextPropertyUpkeepGold).toString(),nextPropertyUpkeepGold:nextPropertyUpkeepGold.toString(),partialNextPayment,paymentPolicy:progressionEconomy.income.policy,
    pendingGold: String(account?.pending_gold ?? '0'),
    properties: landRules.properties.map(property => {
      const quantity = owned.get(property.id) ?? 0;
      const remaining = Math.max(0, landRules.maxOwnedPerProperty - quantity);
      const maxPurchase = Math.min(remaining, landRules.maxPurchaseQuantity);
      return { ...property, owned: quantity, remaining, maxPurchase,
        maxAffordable: Math.min(maxPurchase, Math.floor(gold / property.price)) };
    }), holdings: rows };
}

// Caller already settled due income and holds the character lock. Prices,
// rates, owner, clock and ruleset are selected exclusively on the server.
export async function purchaseLand(sql: Sql, characterId: string, commandId: string,
  propertyId: string, quantity: number, now: Date): Promise<string> {
  const property = landRules.properties.find(entry => entry.id === propertyId);
  if (!property) throw new GameError('PROPERTY_NOT_FOUND', 'That property is not available.', 404);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > landRules.maxPurchaseQuantity) {
    throw new GameError('INVALID_QUANTITY', 'Choose a valid whole number of properties.');
  }
  const row = (await sql.query(`SELECT COALESCE(SUM(quantity),0)::integer AS owned FROM land_holdings
    WHERE character_id=$1 AND property_id=$2`, [characterId, propertyId])).rows[0]!;
  if (row.owned + quantity > landRules.maxOwnedPerProperty) {
    throw new GameError('LAND_LIMIT', `You can own at most ${landRules.maxOwnedPerProperty} of each property.`, 409);
  }
  const cost = property.price * quantity;
  const wallet = (await sql.query('SELECT balance FROM wallets WHERE character_id=$1', [characterId])).rows[0]!;
  if (cost > wallet.balance) throw new GameError('INSUFFICIENT_GOLD', 'You do not have enough gold for those properties.', 409);
  await ledger(sql, commandId, 'land_purchase', [{ characterId, amount: -cost }], landRules.id);
  await sql.query('INSERT INTO income_cycles(character_id,next_payment_at) VALUES($1,$2) ON CONFLICT DO NOTHING',[characterId,new Date(+now+3600000)]);
  const id = randomUUID();
  await sql.query(`INSERT INTO land_holdings(id,character_id,property_id,property_name,ruleset_id,quantity,
    unit_price,hourly_income,hourly_upkeep,interval_seconds,acquired_at,accrued_through)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11)`,
    [id, characterId, property.id, property.name, landRules.id, quantity, property.price,
      property.hourlyIncome, property.hourlyUpkeep, landRules.paymentIntervalSeconds, now]);
  await sql.query('INSERT INTO land_accounts(character_id) VALUES($1) ON CONFLICT DO NOTHING', [characterId]);
  return id;
}
