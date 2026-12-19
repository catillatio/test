import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { type Player, testDatabaseUrl } from './helpers.js';
import { competitionFixture } from './phase6-fixtures.js';

const skip = !testDatabaseUrl;
const attackPath = '/game/battle/attack';
const receiptPath = (commandId: string) => '/api/v1/attack-receipts/' + commandId;

function postAttack(
  r: Awaited<ReturnType<typeof competitionFixture>>,
  actor: Player,
  commandId: string,
  targetCharacterId: string,
  options: { bountyId?: string; accept?: string; csrf?: string; recovery?: boolean } = {},
) {
  const payload = new URLSearchParams({ commandId, targetCharacterId, csrf: options.csrf ?? actor.csrf });
  if (options.bountyId) payload.set('bountyId', options.bountyId);
  const accept = options.accept ?? 'application/json';
  const recovery = options.recovery ?? (accept === 'application/json');
  return r.app.inject({
    method: 'POST',
    url: attackPath,
    headers: {
      accept,
      ...(recovery ? { 'x-kr-attack-recovery': '1' } : {}),
      'content-type': 'application/x-www-form-urlencoded',
      cookie: actor.cookie,
      origin: 'http://localhost:3000',
    },
    payload: payload.toString(),
  });
}

test('the private receipt lookup exposes only committed attack results for the authenticated account', { skip }, async () => {
  const r = await competitionFixture();
  try {
    const attacker = await r.player('Forest Hunter');
    const opponent = await r.player('Forest Rival');
    const outsider = await r.player('Forest Witness');
    const commandId = randomUUID();
    const lookup = (player: Player, id: string) => r.app.inject({ url: receiptPath(id), headers: { cookie: player.cookie } });

    assert.equal((await r.app.inject({ url: receiptPath(commandId) })).statusCode, 401);
    assert.equal((await lookup(attacker, 'invalid-command')).statusCode, 400);
    const missing = await lookup(attacker, commandId);
    assert.equal(missing.statusCode, 200);
    assert.equal(missing.headers['cache-control'], 'no-store');
    assert.deepEqual(missing.json(), { status: 'unknown' });

    const rejected = await postAttack(r, attacker, commandId, opponent.id, { csrf: 'invalid' });
    assert.equal(rejected.statusCode, 403);
    assert.equal(rejected.json().error.code, 'CSRF_REJECTED');
    assert.deepEqual((await lookup(attacker, commandId)).json(), { status: 'unknown' });

    const nonAttackId = randomUUID();
    await r.ok(attacker, '/api/v1/settings/sound', { enabled: '1', volume: 50 }, nonAttackId);
    assert.deepEqual((await lookup(attacker, nonAttackId)).json(), { status: 'unknown' });

    // The ordinary HTML form and the existing JSON report API remain usable.
    const native = await postAttack(r, attacker, commandId, opponent.id, { accept: 'text/html' });
    assert.equal(native.statusCode, 303, native.body);
    const location = String(native.headers.location);
    assert.match(location, /^\/game\/battles\/[a-f0-9-]{36}$/);
    const battleId = location.split('/').at(-1)!;
    const completed = await lookup(attacker, commandId);
    assert.equal(completed.statusCode, 200);
    assert.deepEqual(completed.json(), { status: 'committed', battleId });
    assert.deepEqual((await lookup(outsider, commandId)).json(), { status: 'unknown' });
    assert.deepEqual((await lookup(opponent, commandId)).json(), { status: 'unknown' });
    assert.equal((await r.app.inject({ url: location, headers: { cookie: outsider.cookie } })).statusCode, 404);
    const report = await r.app.inject({ url: '/api/v1/battles/' + battleId, headers: { cookie: attacker.cookie } });
    assert.equal(report.statusCode, 200, report.body);
    assert.equal(report.json().battle.commandId, commandId);
    const legacyJson = await postAttack(r, attacker, commandId, opponent.id, { recovery: false });
    assert.equal(legacyJson.statusCode, 200, legacyJson.body);
    assert.equal(legacyJson.json().battleId, battleId);
    assert.equal(legacyJson.json().state.id, attacker.id);
  } finally {
    await r.close();
  }
});

test('an in-flight bounty receipt stays unknown and identical mobile submissions settle one battle', { skip }, async () => {
  const r = await competitionFixture();
  const pending: ReturnType<typeof postAttack>[] = [];
  try {
    const sponsor = await r.player('Bounty Patron');
    const attacker = await r.player('Bounty Hunter');
    const opponent = await r.player('Bounty Target');
    const nextRival = await r.player('Next Rival');
    await r.legacyArmy(attacker, 10);
    await r.ok(attacker, '/api/v1/inventory/purchases', { itemId: 'iron-sword', quantity: 10 });
    const listing = await r.ok(sponsor, '/api/v1/bounties/placements', { targetCharacterId: opponent.id, amount: 1000 });
    const bountyId = listing.data.bountyId as string;
    await r.db.query('UPDATE characters SET health=1,health_updated_at=$2 WHERE id=$1', [opponent.id, r.now()]);
    const [before, targetBefore] = await Promise.all([r.me(attacker), r.me(opponent)]);
    const commandId = randomUUID();
    const lookup = () => r.app.inject({ url: receiptPath(commandId), headers: { cookie: attacker.cookie } });

    const blocker = await r.db.connect();
    try {
      await blocker.query('BEGIN');
      const holder = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      await blocker.query('SELECT id FROM characters WHERE id=$1 FOR UPDATE', [attacker.id]);
      pending.push(postAttack(r, attacker, commandId, opponent.id, { bountyId }));

      // The command inserts its receipt before attempting the character locks.
      const deadline = performance.now() + 5000;
      while (true) {
        const waiting = (await r.db.query<{ waiting: boolean }>(
          'SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))) AS waiting',
          [holder],
        )).rows[0]!.waiting;
        if (waiting) break;
        assert.ok(performance.now() < deadline, 'Attack transaction reached the disposable character lock');
        await delay(10);
      }
      pending.push(postAttack(r, attacker, commandId, opponent.id, { bountyId }));
      const inFlight = await lookup();
      assert.equal(inFlight.statusCode, 200, inFlight.body);
      assert.deepEqual(inFlight.json(), { status: 'unknown' });
    } finally {
      try {
        await blocker.query('ROLLBACK');
      } finally {
        blocker.release();
      }
    }

    const [first, retry] = await Promise.all(pending);
    assert.equal(first!.statusCode, 200, first!.body);
    assert.equal(retry!.statusCode, 200, retry!.body);
    const { battleId } = first!.json();
    assert.match(battleId, /^[a-f0-9-]{36}$/);
    assert.deepEqual(first!.json(), { commandId, battleId });
    assert.deepEqual(retry!.json(), { commandId, battleId });
    assert.deepEqual((await lookup()).json(), { status: 'committed', battleId });

    const changed = await postAttack(r, attacker, commandId, nextRival.id, { bountyId });
    assert.equal(changed.statusCode, 409);
    assert.equal(changed.json().error.code, 'COMMAND_CONFLICT');
    assert.deepEqual((await lookup()).json(), { status: 'committed', battleId });

    const battles = (await r.db.query('SELECT id,attacker_id,defender_id,result FROM battles')).rows;
    assert.equal(battles.length, 1);
    const battle = battles[0]!;
    assert.equal(battle.id, battleId);
    assert.equal(battle.attacker_id, attacker.id);
    assert.equal(battle.defender_id, opponent.id);
    assert.equal(battle.result.commandId, commandId);
    assert.equal(battle.result.bountyHuntId, bountyId);
    assert.equal(battle.result.bountyClaim.reward, 1000);
    assert.ok(battle.result.loot > 0);
    assert.ok(battle.result.attackerXp > 0);

    const persisted = (await r.db.query(
      'SELECT c.id,c.health,c.spirit,c.xp,w.balance AS gold FROM characters c JOIN wallets w ON w.character_id=c.id WHERE c.id=ANY($1::uuid[])',
      [[attacker.id, opponent.id]],
    )).rows;
    const actor = persisted.find(row => row.id === attacker.id)!;
    const target = persisted.find(row => row.id === opponent.id)!;
    assert.equal(actor.spirit, before.spirit - 1);
    assert.equal(actor.health, battle.result.attackerHealthAfter);
    assert.equal(actor.xp, before.xp + battle.result.attackerXp);
    assert.equal(actor.gold, before.gold + battle.result.loot + 1000);
    assert.equal(target.health, 0);
    assert.equal(target.gold, targetBefore.gold - battle.result.loot);
    assert.equal(target.xp, targetBefore.xp);

    const receipts = (await r.db.query('SELECT kind,result FROM command_receipts WHERE account_id=$1 AND command_id=$2', [attacker.accountId, commandId])).rows;
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]!.kind, 'attack');
    assert.equal(receipts[0]!.result.battleId, battleId);
    const ledger = (await r.db.query(
      'SELECT t.reason,e.character_id,e.amount FROM economy_transactions t JOIN economy_entries e ON e.transaction_id=t.id WHERE t.command_id=$1',
      [commandId],
    )).rows;
    assert.equal(ledger.length, 3);
    for (const entry of [
      { reason: 'battle_loot', character_id: attacker.id, amount: battle.result.loot },
      { reason: 'battle_loot', character_id: opponent.id, amount: -battle.result.loot },
      { reason: 'bounty_reward', character_id: attacker.id, amount: 1000 },
    ]) assert.ok(ledger.some(row => row.reason === entry.reason && row.character_id === entry.character_id && row.amount === entry.amount));
    const claim = (await r.db.query('SELECT status,claimant_id,battle_id FROM bounties WHERE id=$1', [bountyId])).rows[0]!;
    assert.deepEqual(claim, { status: 'claimed', claimant_id: attacker.id, battle_id: battleId });
    assert.equal((await r.db.query('SELECT count(*)::int n FROM bounty_kills WHERE bounty_id=$1', [bountyId])).rows[0]!.n, 1);

    const nextId = randomUUID();
    const next = await postAttack(r, attacker, nextId, nextRival.id);
    assert.equal(next.statusCode, 200, next.body);
    assert.notEqual(next.json().battleId, battleId);
    assert.equal(next.json().commandId, nextId);
    assert.equal((await r.db.query('SELECT count(*)::int n FROM battles')).rows[0]!.n, 2);
    assert.deepEqual((await lookup()).json(), { status: 'committed', battleId });
  } finally {
    await Promise.allSettled(pending);
    await r.close();
  }
});

test('a confirmed mobile rejection stays authoritative across same-intent retries and changing eligibility', { skip }, async () => {
  const r = await competitionFixture();
  try {
    const attacker = await r.player('Undaunted Hunter');
    const opponent = await r.player('Recovering Rival');
    const other = await r.player('Other Rival');
    await r.db.query('UPDATE characters SET health=0,health_updated_at=$2 WHERE id=$1', [opponent.id, r.now()]);
    const unchanged = async () => (await r.db.query(
      'SELECT c.id,c.health,c.spirit,c.xp,c.state_version,w.balance FROM characters c JOIN wallets w ON w.character_id=c.id ORDER BY c.id',
    )).rows;
    const before = await unchanged();
    const commandId = randomUUID();
    const responses = await Promise.all([
      postAttack(r, attacker, commandId, opponent.id),
      postAttack(r, attacker, commandId, opponent.id),
    ]);
    for (const response of responses) assert.equal(response.statusCode, 409, response.body);
    const { error } = responses[0]!.json();
    assert.equal(error.code, 'OPPONENT_DEFEATED');
    assert.deepEqual(responses[1]!.json().error, error);

    const lookup = async () => (await r.app.inject({ url: receiptPath(commandId), headers: { cookie: attacker.cookie } })).json();
    assert.deepEqual(await lookup(), { status: 'rejected', error });
    assert.deepEqual(await unchanged(), before);
    assert.equal((await r.db.query('SELECT count(*)::int n FROM battles')).rows[0]!.n, 0);
    assert.equal((await r.db.query('SELECT count(*)::int n FROM economy_transactions WHERE command_id=$1', [commandId])).rows[0]!.n, 0);
    const rejectedReceipt = (await r.db.query(
      'SELECT kind,result IS NULL AS result_is_null FROM command_receipts WHERE account_id=$1 AND command_id=$2',
      [attacker.accountId, commandId],
    )).rows;
    assert.deepEqual(rejectedReceipt, [{ kind: 'attack-rejected:OPPONENT_DEFEATED:409', result_is_null: true }]);

    await r.db.query('UPDATE characters SET health=max_health WHERE id=$1', [opponent.id]);
    const retried = await postAttack(r, attacker, commandId, opponent.id);
    assert.equal(retried.statusCode, 409);
    assert.deepEqual(retried.json().error, error);
    const nativeRetry = await postAttack(r, attacker, commandId, opponent.id, { accept: 'text/html' });
    assert.equal(nativeRetry.statusCode, 409);
    const changed = await postAttack(r, attacker, commandId, other.id);
    assert.equal(changed.statusCode, 409);
    assert.equal(changed.json().error.code, 'COMMAND_CONFLICT');
    assert.deepEqual(await lookup(), { status: 'rejected', error });
    assert.equal((await r.db.query('SELECT count(*)::int n FROM battles')).rows[0]!.n, 0);

    const subsequent = await postAttack(r, attacker, randomUUID(), opponent.id);
    assert.equal(subsequent.statusCode, 200, subsequent.body);
    assert.equal((await r.db.query('SELECT count(*)::int n FROM battles')).rows[0]!.n, 1);
    assert.deepEqual(await lookup(), { status: 'rejected', error });
  } finally {
    await r.close();
  }
});
