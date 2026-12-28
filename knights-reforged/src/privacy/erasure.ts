import {erasedProfile,erasedInventory,erasedLot,erasedHolding,erasedMaintenance} from './minimization.js';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {type Database,type Sql,transaction} from '../db.js';
import {assertReviewedColumns} from './reviewed-schema.js';
import {privacySchema} from './gate.js';
import {privacyColumns} from './schema.js';
import {authenticate,permitContract,authorize,assertDashboardReview,sha256,type SignedRecord,type ErasureIntent} from './authorization.js';
import {appendIntent,readJournal,type JournalState} from './journal.js';
import {readRemoteJournal} from './journal-remote.js';
const q=(name:string)=>'"'+name.replaceAll('"','""')+'"';
const deletedName='Deleted Warrior';
async function pinRelations(sql:Sql){const schema=(await sql.query('SELECT current_schema() AS schema')).rows[0]!.schema;assert.match(schema,/^[a-z_][a-z0-9_]*$/);await sql.query("SELECT set_config('search_path',$1,true)",[q(schema)+',pg_catalog,pg_temp']);}
// These are personal/social data, not balances or transaction/combat journals.
const deletes:Record<string,string>={
 sessions:'account_id=$2',trade_quotes:'account_id=$2',
 rival_recommendation_entries:'snapshot_id IN(SELECT id FROM rival_recommendation_snapshots WHERE actor_id=$1) OR target_id=$1',
 rival_recommendation_snapshots:'actor_id=$1',
 notification_read_batches:"character_id=$1 OR EXISTS(SELECT 1 FROM jsonb_array_elements(events) e WHERE e->>'id' IN(SELECT id::text FROM realm_messages WHERE author_id=$1 OR profile_id=$1 UNION SELECT id::text FROM army_events WHERE actor_id=$1 OR target_id=$1))",
 npc_sponsorship_holds:'character_id=$1',
 equipment_slots:'character_id=$1',army_stacks:'character_id=$1',income_cycles:'character_id=$1',
 character_income_feedback:'character_id=$1',character_progression_epochs:'character_id=$1',
 champion_standings:'character_id=$1',competitive_statistics:'character_id=$1',legacy_casualty_statistics:'character_id=$1',
 character_achievements:'character_id=$1',
 inventory_lots:'character_id=$1 AND NOT EXISTS(SELECT 1 FROM inventory_acquisition_events e WHERE e.lot_id=t.id)',
 inventory_entries:'character_id=$1 AND NOT EXISTS(SELECT 1 FROM inventory_acquisition_events e WHERE e.inventory_entry_id=t.id OR e.lot_id IN(SELECT l.id FROM inventory_lots l WHERE l.inventory_entry_id=t.id))',
 land_holdings:'character_id=$1 AND NOT EXISTS(SELECT 1 FROM land_sales s WHERE s.holding_id=t.id) AND NOT EXISTS(SELECT 1 FROM land_income_settlements s WHERE s.holding_id=t.id) AND NOT EXISTS(SELECT 1 FROM land_partial_settlements s WHERE s.holding_id=t.id)',
 character_quest_progress:'character_id=$1',character_loot:'character_id=$1',progression_awards:'character_id=$1',skill_allocations:'character_id=$1',
  social_reports:'reporter_id=$1 OR message_id IN (SELECT id FROM realm_messages WHERE author_id=$1 OR profile_id=$1)',
 social_moderation:'character_id=$1 OR actor_id=$1 OR message_id IN (SELECT id FROM realm_messages WHERE author_id=$1 OR profile_id=$1)',
 social_mutes:'character_id=$1',social_blocks:'character_id=$1 OR blocked_id=$1',social_user_reports:'reporter_id=$1 OR target_id=$1',
 army_links:'low_id=$1 OR high_id=$1',army_invitation_codes:'character_id=$1',
 notification_reads:'character_id=$1 OR event_id IN (SELECT id FROM realm_messages WHERE author_id=$1 OR profile_id=$1) OR event_id IN (SELECT id FROM army_events WHERE actor_id=$1 OR target_id=$1)',
 realm_messages:'author_id=$1 OR profile_id=$1',army_events:'actor_id=$1 OR target_id=$1',
 competitive_attention_starts:'character_id=$1',army_attention_starts:'character_id=$1',notification_state:'character_id=$1',
 player_preferences:'character_id=$1',sound_preferences:'character_id=$1',tutorial_steps:'character_id=$1',tutorial_guides:'character_id=$1',
 community_policy_acceptances:'character_id=$1',content_policy_rejections:'character_id=$1',
 command_receipts:'account_id=$2',account_deletion_requests:'account_id=$2',
 authentication_limits:`key_hash IN (SELECT encode(sha256(convert_to(scope||':'||username,'UTF8')),'hex') FROM accounts WHERE id=$2)`
};
// Only the existing subject-bound SECURITY DEFINER capability performs asset
// minimization or the narrowly authorized permanent-achievement removal. The
// restricted operator never gets general financial/asset DELETE/UPDATE grants.
const detachedDeletes=new Set(['equipment_slots','army_stacks','income_cycles','character_income_feedback',
 'character_progression_epochs','champion_standings','competitive_statistics','legacy_casualty_statistics',
 'character_achievements','inventory_entries','inventory_lots','land_holdings']);
function expressions(table:string){
 let value='to_jsonb(t)',where='true';
 if(deletes[table])where=`NOT coalesce((${deletes[table]}),false)`;
 if(table==='accounts')where='id<>$2';
 if(table==='characters')value=`CASE WHEN id=$1 THEN to_jsonb(jsonb_populate_record(t,'${JSON.stringify(erasedProfile)}'::jsonb)) ELSE to_jsonb(t) END`;
 const projection=table==='inventory_entries'?erasedInventory:table==='inventory_lots'?erasedLot:table==='land_holdings'?erasedHolding:table==='maintenance_accounts'?erasedMaintenance:null;
 if(projection)value=`CASE WHEN character_id=$1 THEN to_jsonb(jsonb_populate_record(t,'${JSON.stringify(projection)}'::jsonb))${table==='land_holdings'?"||jsonb_build_object('closed_at',coalesce(t.closed_at,transaction_timestamp()))":''} ELSE to_jsonb(t) END`;

 if(table==='battles')value=`to_jsonb(t)||jsonb_build_object('snapshot',erase_account_identity_labels(snapshot,$1,$2,attacker_id=$1,defender_id=$1),'result',erase_account_identity_labels(result,$1,$2,attacker_id=$1,defender_id=$1))`;
 if(table==='command_receipts')value=`to_jsonb(t)||jsonb_build_object('result',${receiptRedaction()})`;
 return {value,where};
}
function receiptRedaction(){return `CASE WHEN result IS NULL THEN result ELSE
 CASE WHEN command_id IN(SELECT command_id FROM army_events WHERE actor_id=$1 OR target_id=$1)
  OR result->>'battleId' IN(SELECT id::text FROM battles WHERE attacker_id=$1 OR defender_id=$1)
  OR result#>>'{data,battle,attackerId}'=$1::text OR result#>>'{data,battle,defenderId}'=$1::text
 THEN erase_account_identity_labels(result,$1,$2)||jsonb_build_object('message','Action recorded.')
 ELSE erase_account_identity_labels(result,$1,$2) END END`;}
export async function assertReviewedSchema(sql:Sql){assert.ok(await privacySchema(sql),'Current privacy schema required.');return assertReviewedColumns(sql);}
// Every full row is covered. Expected projection models ONLY approved personal
// removals. PostgreSQL hashes rows; Node receives 500 fixed-size digests at once,
// never whole historical battle payloads. Unchanged financial records must match.
async function witness(sql:Sql,params:unknown[],expected:boolean){
 const saved:Record<string,string>={};
 saved.credentials=(await sql.query('SELECT account_erasure_credentials_witness($1) AS witness',[params[1]])).rows[0]!.witness;
 for(const table of Object.keys(privacyColumns)){
  if(['account_erasures','account_erasure_checkpoints'].includes(table))continue;
  const {value,where}=expressions(table);
  const columns=(await sql.query(`SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid=i.indrelid
   AND a.attnum=ANY(i.indkey) WHERE i.indrelid=$1::regclass AND i.indisprimary ORDER BY array_position(i.indkey,a.attnum)`,[table])).rows.map(r=>q(r.attname));
  const digest=createHash('sha256');let count=0;
  await sql.query(`DECLARE erasure_rows NO SCROLL CURSOR FOR WITH erasure_types AS (SELECT $1::uuid AS character,$2::uuid AS account,$3::uuid AS request,$4::text AS redacted_name,$5::timestamptz AS completed) SELECT sha256(convert_to((${expected?value:'to_jsonb(t)'})::text,'UTF8')) AS digest FROM ${table==='accounts'?"(SELECT id,username,created_at,login_disabled FROM accounts)":q(table)} t WHERE (${expected?where:'true'}) ORDER BY ${columns.length?columns.join(','):'digest'}`,
   // PostgreSQL needs all parameter types even when this table uses a subset.
   // A CTE below supplies them without making any data available to Node.
   params);
  try{for(;;){const rows=(await sql.query('FETCH FORWARD 500 FROM erasure_rows')).rows;if(!rows.length)break;for(const row of rows){digest.update(row.digest);count++;}}}
  finally{await sql.query('CLOSE erasure_rows');}
  saved[table]=count+':'+digest.digest('hex');
 }
 return saved;
}
async function identity(sql:Sql){return (await sql.query(`SELECT current_database() AS name,(SELECT oid::text FROM pg_database WHERE datname=current_database()) AS oid,
 encode(sha256(convert_to((SELECT system_identifier::text FROM pg_control_system()),'UTF8')),'hex') AS cluster`)).rows[0]!;}
async function preconditions(sql:Sql,intent:ErasureIntent,restore:boolean){
 const account=(await sql.query('SELECT a.id,c.id AS character_id FROM accounts a LEFT JOIN characters c ON c.account_id=a.id WHERE a.id=$1',[intent.accountId])).rows[0];
 if(!account){assert.ok(restore);assert.equal((await sql.query('SELECT 1 FROM characters WHERE id=$1',[intent.characterId])).rowCount,0);return false;}
 assert.ok(account.character_id===intent.characterId,'Stale account/character identity.');
 const held=(await sql.query(`SELECT
 EXISTS(SELECT 1 FROM bounties WHERE (sponsor_id=$1 OR target_id=$1 OR claimant_id=$1) AND status='active') OR
 EXISTS(SELECT 1 FROM authorized_gold_grants WHERE account_id=$2) OR
 EXISTS(SELECT 1 FROM development_accounts WHERE account_id=$2) OR
 EXISTS(SELECT 1 FROM development_bots WHERE character_id=$1) OR
 EXISTS(SELECT 1 FROM hudson_equipment_grants WHERE account_id=$2) OR
 EXISTS(SELECT 1 FROM private_alpha_initializations WHERE dev_account_id=$2) AS held`,[intent.characterId,intent.accountId])).rows[0]!.held;
 assert.equal(held,false,'Escrow or immutable identifying-record hold; manual policy review required.');
 if(!restore)assert.equal((await sql.query("SELECT 1 FROM account_deletion_requests WHERE id=$1 AND account_id=$2 AND status='pending' FOR UPDATE",[intent.requestId,intent.accountId])).rowCount,1,'Authenticated pending deletion request required.');
 return true;
}
async function erase(sql:Sql,intent:ErasureIntent,policyId:string,intentDigest:string,sourceDigest:string,restore:boolean,execution:SignedRecord){
 const old=(await sql.query('SELECT * FROM account_erasures WHERE operation_id=$1 OR account_id=$2',[intent.operationId,intent.accountId])).rows;
 if(old.length){assert.equal(old.length,1);assert.equal(old[0]!.intent_sha256,intentDigest);assert.equal(old[0]!.operation_id,intent.operationId);await verifyErased(sql,intent,old[0]!.outcome);return old[0]!.outcome as string;}
 const exists=await preconditions(sql,intent,restore),now=new Date();
 if(exists){
  const params=[intent.characterId,intent.accountId,intent.requestId,deletedName,now.toISOString()];
  const before=await witness(sql,params,true);
  await sql.query(`UPDATE command_receipts SET result=${receiptRedaction()} WHERE account_id<>$2 AND result IS DISTINCT FROM ${receiptRedaction()}`,params.slice(0,2));
  await sql.query(`UPDATE battles SET snapshot=erase_account_identity_labels(snapshot,$1,$2,attacker_id=$1,defender_id=$1),result=erase_account_identity_labels(result,$1,$2,attacker_id=$1,defender_id=$1) WHERE snapshot IS DISTINCT FROM erase_account_identity_labels(snapshot,$1,$2,attacker_id=$1,defender_id=$1) OR result IS DISTINCT FROM erase_account_identity_labels(result,$1,$2,attacker_id=$1,defender_id=$1)`,params.slice(0,2));
  for(const [table,predicate] of Object.entries(deletes)){
   if(detachedDeletes.has(table))continue;
   // Keep dependent social/attention rows ahead of their parents. Accounts still
   // contain the original username here, so its rate-limit keys can be erased.
   await typedQuery(sql,`DELETE FROM ${q(table)} WHERE ${predicate}`,params);
  }
  await sql.query('SELECT detach_erased_identity($1,$2)',[intent.characterId,intent.accountId]);
  const after=await witness(sql,params,false);for(const table of Object.keys(before))assert.ok(after[table]===before[table],'Erasure preservation mismatch: '+table);
 }
 const outcome=exists?'erased':'absent_in_restore';
 await sql.query(`INSERT INTO account_erasures(operation_id,account_id,character_id,request_id,intent_sha256,policy_id,source_scope_sha256,outcome,execution_proof) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[intent.operationId,intent.accountId,intent.characterId,intent.requestId,intentDigest,policyId,sourceDigest,outcome,execution]);
 await verifyErased(sql,intent,outcome);return outcome;
}
async function typedQuery(sql:Sql,statement:string,params:unknown[]){return sql.query(`WITH erasure_types AS (SELECT $1::uuid AS character,$2::uuid AS account,$3::uuid AS request,$4::text AS redacted_name,$5::timestamptz AS completed) ${statement}`,params);}
export async function verifyErased(sql:Sql,intent:ErasureIntent,outcome:string){
 if(outcome==='absent_in_restore'){assert.equal((await sql.query('SELECT 1 FROM accounts WHERE id=$1 UNION ALL SELECT 1 FROM characters WHERE id=$2',[intent.accountId,intent.characterId])).rowCount,0);return;}
 const row=(await sql.query(`SELECT c.*,account_erasure_credentials_removed($1) AS credentials_removed FROM characters c WHERE c.id=$2`,[intent.accountId,intent.characterId])).rows[0];
 assert.ok(row);for(const [field,value] of Object.entries(erasedProfile)){if(typeof value==='string'&&value.startsWith('1970-'))assert.equal(new Date(row[field]).toISOString(),value);else assert.equal(row[field],value,'Erased profile retains '+field);}
 assert.equal(row.account_id,null);assert.equal((await sql.query('SELECT 1 FROM abandoned_kingdoms WHERE character_id=$1',[intent.characterId])).rowCount,0);assert.equal(row.name,deletedName);assert.equal(row.credentials_removed,true);
 assert.equal((await sql.query('SELECT 1 FROM accounts WHERE id=$1',[intent.accountId])).rowCount,0);
 const params=[intent.characterId,intent.accountId,intent.requestId,deletedName,new Date().toISOString()];
 for(const [table,predicate] of Object.entries(deletes))assert.equal((await typedQuery(sql,`SELECT 1 FROM ${q(table)} t WHERE ${predicate} LIMIT 1`,params)).rowCount,0,'Personal data remains: '+table);
 for(const [table,predicate] of [['inventory_entries','quantity<>0'],['inventory_lots','remaining_quantity<>0'],['land_holdings','quantity<>0 OR closed_at IS NULL'],['maintenance_accounts',"hourly_rate<>0 OR NOT paused OR settled_at<>'1970-01-01T00:00:00.000Z'::timestamptz"]])
  assert.equal((await sql.query(`SELECT 1 FROM ${q(table!)} WHERE character_id=$1 AND (${predicate}) LIMIT 1`,[intent.characterId])).rowCount,0,'Live asset state remains: '+table);
 assert.equal((await sql.query(`SELECT 1 FROM battles WHERE snapshot IS DISTINCT FROM erase_account_identity_labels(snapshot,$1,$2,attacker_id=$1,defender_id=$1)
 OR result IS DISTINCT FROM erase_account_identity_labels(result,$1,$2,attacker_id=$1,defender_id=$1) LIMIT 1`,[intent.characterId,intent.accountId])).rowCount,0,'Unreconciled battle labels.');
 assert.equal((await sql.query(`SELECT 1 FROM command_receipts WHERE result IS DISTINCT FROM ${receiptRedaction()} LIMIT 1`,[intent.characterId,intent.accountId])).rowCount,0,'Unreconciled receipt labels.');
}
export interface ErasureOptions {enabled:boolean;publicKey:string;policy:SignedRecord;intent:SignedRecord;permit:SignedRecord;journalPath:string;codeSha:string;candidateDigest:string;verifyCoordinator:()=>Promise<unknown>;}
export async function fulfillErasure(db:Database,options:ErasureOptions){
 assert.equal(options.enabled,true,'Erasure execution is disabled.');
 assert.equal(typeof options.verifyCoordinator,'function','Protected release coordinator required.');
 const auth=authorize(options.policy,options.intent,options.permit,options.publicKey);assert.equal(auth.permit.codeSha,options.codeSha);assert.equal(auth.permit.candidateDigest,options.candidateDigest);
 await options.verifyCoordinator();
 return transaction(db,async sql=>{
  await sql.query("SET LOCAL statement_timeout='120s'; SET LOCAL transaction_timeout='300s'");await pinRelations(sql);const dashboard=await assertReviewedSchema(sql);
  if(dashboard)assertDashboardReview(auth.permit,auth.intent);
  const live=await identity(sql);assert.equal(live.name,auth.permit.targetDatabase);assert.equal(live.oid,auth.permit.targetOid);assert.equal(live.cluster,auth.permit.targetClusterDigest);
  const state=await readJournal(options.journalPath,options.publicKey);
  assert.equal(state.sequence,auth.permit.journalSequence);assert.equal(state.root,auth.permit.journalRoot);
  const already=state.entries.find(e=>e.intent.operationId===auth.intent.operationId);
  if(!already)await preconditions(sql,auth.intent,auth.permit.mode==='restore');
  authorize(options.policy,options.intent,options.permit,options.publicKey);
  await options.verifyCoordinator();
  const next=auth.permit.mode==='fulfill'?await appendIntent(options.journalPath,options.publicKey,options.intent,options.policy,options.permit,state):state;
  assert.ok(next.entries.some(e=>e.entry.intent.payload===options.intent.payload&&e.entry.intent.signature===options.intent.signature),'Restore must use a previously recorded permanent erasure intent.');
  const result=await erase(sql,auth.intent,auth.policy.policyId,auth.intentDigest,sha256(JSON.stringify(auth.intent.sourceScope)),auth.permit.mode==='restore',options.permit);
  await checkpoint(sql,next,sha256(JSON.stringify(auth.intent.sourceScope)),options.publicKey,dashboard);authorize(options.policy,options.intent,options.permit,options.publicKey);await options.verifyCoordinator();return {result,sequence:next.sequence,journalDurable:true};
 },{expansionLock:'exclusive'});
}
function verifyReceiptApproval(receipt:Record<string,any>,entry:JournalState['entries'][number],publicKey:string,dashboard:boolean){
 const {intent}=entry,execution=authenticate(receipt.execution_proof,publicKey,permitContract);
 assert.ok(receipt.operation_id===intent.operationId&&receipt.intent_sha256===sha256(entry.entry.intent.payload)&&receipt.account_id===intent.accountId&&receipt.character_id===intent.characterId&&receipt.request_id===intent.requestId&&receipt.source_scope_sha256===sha256(JSON.stringify(intent.sourceScope)),'Erasure receipt binding mismatch.');
 assert.equal(receipt.policy_id,JSON.parse(Buffer.from(entry.entry.policy.payload,'base64url').toString('utf8')).policyId);
 assert.ok(execution.operationId===intent.operationId&&execution.intentDigest===sha256(entry.entry.intent.payload)&&execution.policyDigest===intent.policyDigest,'Execution approval binding mismatch.');
 if(dashboard)assertDashboardReview(execution,intent);
 const issued=Date.parse(execution.issuedAt),expires=Date.parse(execution.expiresAt);
 assert.ok(expires>issued&&expires-issued<=900000&&+receipt.completed_at>=issued-30000&&+receipt.completed_at<=expires,'Execution approval time mismatch.');
 assert.ok(Date.parse(execution.recoveryVerifiedAt)<=issued+30000&&issued-Date.parse(execution.recoveryVerifiedAt)<=7200000);
 if(execution.mode==='fulfill'){assert.equal(execution.targetDatabase,intent.sourceScope.database);assert.equal(execution.targetClusterDigest,intent.sourceScope.clusterDigest);assert.equal(receipt.outcome,'erased');}
}
async function checkpoint(sql:Sql,state:JournalState,scope:string,publicKey:string,dashboard:boolean){
 // Only checkpoint a journal head after ALL its intents are verified here.
 for(const entry of state.entries){
  const receipt=(await sql.query('SELECT * FROM account_erasures WHERE operation_id=$1',[entry.intent.operationId])).rows[0];
  if(!receipt)return; // A multi-intent old restore remains fenced until complete.
  verifyReceiptApproval(receipt,entry,publicKey,dashboard);await verifyErased(sql,entry.intent,receipt.outcome);
 }
 const old=(await sql.query('SELECT root_sha256 FROM account_erasure_checkpoints WHERE sequence=$1',[state.sequence])).rows[0];
 if(old)assert.equal(old.root_sha256,state.root);else await sql.query('INSERT INTO account_erasure_checkpoints(sequence,root_sha256,source_scope_sha256) VALUES($1,$2,$3)',[state.sequence,state.root,scope]);
}
interface ErasureFenceOptions {required:boolean;journalPath?:string;publicKey?:string;journalUrl?:string;journalToken?:string;journalScope?:string;fetcher?:typeof fetch}
async function activeJournal(sql:Sql,options:ErasureFenceOptions){
 const installed=await privacySchema(sql);const hasRecords=installed&&!!(await sql.query('SELECT 1 FROM account_erasures LIMIT 1')).rowCount;
 if(!options.required&&!hasRecords)return;
 assert.ok(installed&&options.required&&options.publicKey&&(options.journalUrl||options.journalPath),'Erasure reconciliation is required before startup.');
 const state=options.journalUrl?await readRemoteJournal({journalUrl:options.journalUrl,journalToken:options.journalToken??'',journalScope:options.journalScope??'',publicKey:options.publicKey,fetcher:options.fetcher}):await readJournal(options.journalPath!,options.publicKey);
 return {state,publicKey:options.publicKey};
}

async function assertJournalReceipts(sql:Sql,{state,publicKey}:{state:JournalState;publicKey:string}){
 const dashboard=await assertReviewedSchema(sql);
 const receipts=(await sql.query('SELECT * FROM account_erasures')).rows;
 assert.equal(receipts.length,state.entries.length,'Unreconciled restored account data.');
 for(const entry of state.entries){
  const receipt=receipts.find(r=>r.operation_id===entry.intent.operationId);assert.ok(receipt);
  verifyReceiptApproval(receipt,entry,publicKey,dashboard);await verifyErased(sql,entry.intent,receipt.outcome);
 }
 if(state.sequence){const mark=(await sql.query('SELECT root_sha256 FROM account_erasure_checkpoints WHERE sequence=$1',[state.sequence])).rows[0];assert.equal(mark?.root_sha256,state.root,'Journal checkpoint mismatch.');}
}

export async function assertErasureFenceSnapshot(sql:Sql,options:ErasureFenceOptions){
 try{
  const journal=await activeJournal(sql,options);
  if(journal)await assertJournalReceipts(sql,journal);
 }catch{throw new Error('Account erasure reconciliation failed; startup/promotion is blocked.');}
}

export async function assertErasureFence(db:Database,options:ErasureFenceOptions){
 try{
  const journal=await activeJournal(db,options);
  if(!journal)return;
  await transaction(db,async sql=>{
   await sql.query("SET LOCAL statement_timeout='120s'; SET LOCAL transaction_timeout='300s'");
   await pinRelations(sql);
   await assertJournalReceipts(sql,journal);
  },{expansionLock:'exclusive'});
 }catch{throw new Error('Account erasure reconciliation failed; startup/promotion is blocked.');}
}
