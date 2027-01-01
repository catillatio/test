import { randomUUID } from 'node:crypto';
import {progressionEconomy} from './progression-economy-rules.js';
import { type Sql } from './db.js';
import { GameError } from './errors.js';
import { alpha,propertyById,propertyPrice,propertyQuote } from './alpha-rules.js';
import { getLandState,accrueHolding,type LandState,type HoldingRow } from './land.js';
import { ledger,creditGold } from './economy.js';
import {propertyName} from './property-presentation.js';
import {realmPolicy} from './realm-policy.js';import {contentCatalog} from './expansion-content.js';

export type EstateState = Omit<LandState,'properties'> & {
  equipmentUpkeep:number; totalUpkeep:number;
  properties:(Omit<LandState['properties'][number],'price'>&{price:number|null;quoteUnavailable?:string;level:number;unlocked:boolean;art:string;basePrice:number;priceSteps:number[];saleRefundSteps:number[];saleNetIncomeSteps:number[];maxSell:number;projectedBuyNetSteps:number[];projectedSaleNetSteps:number[]})[];
};
export async function estateState(sql:Sql,characterId:string,gold:number,equipmentUpkeep:number,level:number):Promise<EstateState> {
  const alpha=contentCatalog((await realmPolicy(sql)).catalogId);
  const state=await getLandState(sql,characterId,gold);
  const saleLots=(await sql.query('SELECT property_id,quantity,unit_price,hourly_income,hourly_upkeep FROM land_holdings WHERE character_id=$1 AND quantity>0 ORDER BY acquired_at,purchase_order,id',[characterId])).rows;
  const properties=alpha.properties.map(property=> {
    const owned=state.holdings.filter(holding=>holding.propertyId===property.id).reduce((n,holding)=>n+holding.quantity,0);
    const remaining=Math.max(0,alpha.limits.property-owned);
    const priceSteps:number[]=[];
    for(let i=0;i<Math.min(remaining,alpha.limits.landTransaction);i++){try{priceSteps.push(propertyPrice(property.price,owned+i));}catch(error){if(error instanceof RangeError)break;throw error;}}
    const maxPurchase=priceSteps.length;
    let total=0,maxAffordable=0;
    for (const price of priceSteps) { if (total+price>gold) break;total+=price;maxAffordable++; }
    const lots=saleLots.filter(holding=>holding.property_id===property.id);
    const saleUnits=lots.flatMap(holding=>Array.from({length:Math.min(holding.quantity,alpha.limits.landTransaction)},()=>Math.floor(holding.unit_price/2))).slice(0,alpha.limits.landTransaction);
    const saleRefundSteps=saleUnits.map((_,i)=>saleUnits.slice(0,i+1).reduce((n,p)=>n+p,0));
    const saleIncome=lots.flatMap(holding=>Array.from({length:Math.min(holding.quantity,alpha.limits.landTransaction)},()=>holding.hourly_income-holding.hourly_upkeep)).slice(0,alpha.limits.landTransaction);
    const saleNetIncomeSteps=saleIncome.map((_,i)=>saleIncome.slice(0,i+1).reduce((n,p)=>n+p,0));
    const net=state.hourlyIncome-state.hourlyUpkeep-equipmentUpkeep;
    let price:number|null;try{price=propertyPrice(property.price,owned);}catch(error){if(!(error instanceof RangeError))throw error;price=null;}
    // Null is an explicit unavailable quote, never a clamped substitute price.
    return {...property,name:propertyName(property.id,property.name),projectedBuyNetSteps:priceSteps.map((_,i)=>net+(i+1)*(property.hourlyIncome-property.hourlyUpkeep)),projectedSaleNetSteps:saleNetIncomeSteps.map(n=>net-n),saleRefundSteps,saleNetIncomeSteps,maxSell:Math.min(owned,alpha.limits.landTransaction),unlocked:level>=property.level,basePrice:property.price,price,owned,remaining,maxPurchase,maxAffordable,priceSteps,...(!maxPurchase&&remaining>0?{quoteUnavailable:'The next progressive price exceeds the carried-gold transaction limit.'}:{})};
  });
  return {...state,holdings:state.holdings.map(h=>({...h,name:propertyName(h.propertyId,h.name)})),rulesetId:alpha.id,properties,equipmentUpkeep,totalUpkeep:state.hourlyUpkeep+equipmentUpkeep,
    netHourlyIncome:state.hourlyIncome-state.hourlyUpkeep-equipmentUpkeep};
}

export async function buyEstate(sql:Sql,characterId:string,level:number,propertyId:string,quantity:number,commandId:string,now:Date) {
  const alpha=contentCatalog((await realmPolicy(sql)).catalogId),propertyById=new Map(alpha.properties.map(p=>[p.id,p]));
  const property=propertyById.get(propertyId);
  if (!property) throw new GameError('PROPERTY_NOT_FOUND','That property is not available.',404);
  if (level<property.level) throw new GameError('LEVEL_REQUIRED',`${propertyName(property.id,property.name)} unlocks at level ${property.level}.`,409);
  const owned=(await sql.query('SELECT COALESCE(SUM(quantity),0)::int AS quantity FROM land_holdings WHERE character_id=$1 AND property_id=$2',[characterId,propertyId])).rows[0]!.quantity as number;
  if (owned+quantity>alpha.limits.property) throw new GameError('LAND_LIMIT','The property ownership limit has been reached.',409);
  let prices:number[];try{prices=propertyQuote(property.price,owned,quantity);}catch(error){if(!(error instanceof RangeError))throw error;throw new GameError('TRANSACTION_LIMIT','That progressive purchase exceeds the carried-gold transaction limit. Choose a smaller available quantity.',409);}const cost=prices.reduce((n,price)=>n+price,0);
  if(!Number.isSafeInteger(cost)||cost>2147483647)throw new GameError('TRANSACTION_LIMIT','That batch exceeds the carried-gold transaction limit. Buy a smaller quantity.',409);
  const transactionId=await ledger(sql,commandId,'land_purchase',[{characterId,amount:-cost}],alpha.id);
  await sql.query('INSERT INTO income_cycles(character_id,next_payment_at) VALUES($1,$2) ON CONFLICT DO NOTHING',[characterId,new Date(+now+3600000)]);
  let first='';
  // Each differently priced unit has a durable acquisition cost and the same
  // server purchase clock. Old multi-unit batches remain untouched.
  for (const price of prices) {
    const id=randomUUID();first ||= id;
    await sql.query(`INSERT INTO land_holdings(id,character_id,property_id,property_name,ruleset_id,quantity,original_quantity,unit_price,hourly_income,hourly_upkeep,interval_seconds,acquired_at,accrued_through)
      VALUES($1,$2,$3,$4,$5,1,1,$6,$7,$8,3600,$9,$9)`,[id,characterId,propertyId,propertyName(property.id,property.name),alpha.id,price,property.hourlyIncome,property.hourlyUpkeep,now]);
  }
  return {holdingId:first,cost,transactionId};
}

export async function sellEstate(sql:Sql,characterId:string,propertyId:string,quantity:number,commandId:string,now:Date) {
  const alpha=contentCatalog((await realmPolicy(sql)).catalogId);
  const batches=(await sql.query<HoldingRow>('SELECT * FROM land_holdings WHERE character_id=$1 AND property_id=$2 AND quantity>0 ORDER BY acquired_at,purchase_order,id FOR UPDATE',[characterId,propertyId])).rows;
  if (batches.reduce((n,batch)=>n+batch.quantity,0)<quantity) throw new GameError('PROPERTY_NOT_OWNED','You do not own that many properties.',409);
  let left=quantity;let refund=0;let earned=0n;
  for (const batch of batches) {
    const sold=Math.min(left,batch.quantity);if (!sold) break;
    earned+=await accrueHolding(sql,batch,now,'sale');
    const unitRefund=Math.floor(batch.unit_price/2);refund+=unitRefund*sold;
    await sql.query('UPDATE land_holdings SET quantity=quantity-$2,closed_at=CASE WHEN quantity=$2 THEN $3 ELSE closed_at END WHERE id=$1',[batch.id,sold,now]);
    await sql.query('INSERT INTO land_sales(id,holding_id,character_id,quantity,unit_refund,ruleset_id,command_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [randomUUID(),batch.id,characterId,sold,unitRefund,alpha.id,commandId,now]);left-=sold;
  }
  if(earned)await creditGold(sql,characterId,earned,commandId,'land_income',progressionEconomy.id);
  await creditGold(sql,characterId,BigInt(refund),commandId,'land_sale',alpha.id);
  return refund;
}
