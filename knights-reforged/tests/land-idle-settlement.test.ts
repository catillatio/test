import assert from 'node:assert/strict';
import test from 'node:test';
import type { QueryResultRow } from 'pg';
import { realm, testDatabaseUrl } from './helpers.js';
import { transaction, type Sql } from '../src/db.js';
import { ledger } from '../src/economy.js';
import { lockCharacters } from '../src/game.js';
import { settleLand } from '../src/land.js';
import { alpha } from '../src/alpha-rules.js';

test('future estate payments skip lot locks and no-op writes, while due and deferred credits remain exact',
  { skip: !testDatabaseUrl }, async () => {
    let now = new Date('2038-08-01T12:00:00Z');
    const r = await realm({ isolated: true, clock: () => now });
    try {
      const actor = await r.player('Synthetic Estate Owner');
      const { id } = actor;
      const property = alpha.properties.find(entry => entry.id === 'smallholding')!;
      const earned = property.hourlyIncome - property.hourlyUpkeep;
      assert.ok(earned > 0);
      const max = 2147483647;
      const wallet = async () => (await r.db.query('SELECT balance FROM wallets WHERE character_id=$1', [id])).rows[0]!.balance;
      const pending = async () => (await r.db.query('SELECT pending_gold::text,ctid::text FROM land_accounts WHERE character_id=$1', [id])).rows[0];
      const settle = async (queries: string[] = []) => transaction(r.db, async client => {
        await lockCharacters(client, [id]);
        const measured: Sql = {
          query<T extends QueryResultRow>(text: string, values?: unknown[]) {
            queries.push(text);
            return client.query<T>(text, values);
          }
        };
        return settleLand(measured, id, now);
      });
      assert.equal(await settle(), false);
      assert.equal((await r.db.query('SELECT count(*)::int n FROM income_cycles WHERE character_id=$1', [id])).rows[0]!.n, 0);
      await r.db.query(`INSERT INTO land_holdings
        (id,character_id,property_id,property_name,ruleset_id,quantity,original_quantity,unit_price,hourly_income,hourly_upkeep,interval_seconds,acquired_at,accrued_through)
        VALUES(gen_random_uuid(),$1,$2,$3,$4,1,1,500,$5,$6,3600,$7,$7)`,
        [id, property.id, property.name, alpha.id, property.hourlyIncome, property.hourlyUpkeep, now]);
      assert.equal(await settle(), false);
      assert.equal(+new Date((await r.db.query('SELECT next_payment_at FROM income_cycles WHERE character_id=$1', [id])).rows[0]!.next_payment_at), +now + 3600000);
      const originalPending = await pending();
      const queries: string[] = [];
      assert.equal(await settle(queries), false);
      assert.ok(!queries.some(statement => /land_holdings|INSERT INTO income_cycles|UPDATE land_accounts/.test(statement)));
      assert.deepEqual(await pending(), originalPending);
      await r.prepare(actor, max - await wallet());

      now = new Date(+now + 3600000);
      const outcomes = await Promise.all([settle(), settle(), settle()]);
      assert.equal(outcomes.filter(Boolean).length, 1);
      assert.equal(await wallet(), max);
      assert.equal((await pending())!.pending_gold, String(earned));
      const receipts = await r.db.query('SELECT net_gold::text,interval_count::text FROM land_income_settlements');
      assert.deepEqual(receipts.rows, [{ net_gold: String(earned), interval_count: '1' }]);

      await transaction(r.db, async client => {
        await lockCharacters(client, [id]);
        await ledger(client, null, 'synthetic_fixture_spend', [{ characterId: id, amount: -earned }], alpha.id);
      });
      const concurrentCredits = await Promise.all([settle(), settle()]);
      assert.equal(concurrentCredits.filter(Boolean).length, 1);
      assert.equal(await wallet(), max);
      assert.equal((await pending())!.pending_gold, '0');
      assert.deepEqual((await r.db.query('SELECT net_gold::text,interval_count::text FROM land_income_settlements')).rows, receipts.rows);
    } finally {
      await r.close();
    }
  });
