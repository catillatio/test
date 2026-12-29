import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import {authenticate, createSession, findSession, registerAccount, tokenHash} from '../src/auth.js';
import {requestAccountDeletion} from '../src/account-safety.js';
import {inspectRecoveryAccount, managePasswordRecovery} from '../src/password-recovery.js';
import {realm, testDatabaseUrl} from './helpers.js';

const ownerEnv = {
  NODE_ENV:'production', KINGDOM_PRIVATE_ALPHA:'1', ALLOW_OWNER_PASSWORD_RECOVERY:'1',
  DATABASE_URL:'postgres://fixture@fixture.railway.internal/fixture',
  RAILWAY_SERVICE_ID:randomUUID(), RAILWAY_ENVIRONMENT_ID:randomUUID(),
  APP_ORIGIN:'https://recovery.example',
};
const oldPassword = 'Old synthetic password';
const newPassword = 'New synthetic password';
const recoveryPath = '/password-reset';

async function fixture(t: TestContext) {
  const r = await realm({isolated:true});
  t.after(r.close);
  const player = await registerAccount(r.db,{username:'recover_me', name:'Recovery Knight', password:oldPassword});
  const manage = (action:Parameters<typeof managePasswordRecovery>[2], accountId = player.accountId) =>
    managePasswordRecovery(r.db, ownerEnv, action, accountId, accountId);
  async function issue(accountId = player.accountId, action:'issue'|'issue-24h' = 'issue') {
    const result = await manage(action,accountId);
    assert.ok('link' in result);
    const url = new URL(result.link!);
    assert.equal(url.origin,ownerEnv.APP_ORIGIN);
    assert.equal(url.pathname,recoveryPath);
    assert.equal(url.search,'');
    return url.hash.slice(1);
  }
  const landing = await r.app.inject({method:'GET',url:recoveryPath});
  assert.equal(landing.statusCode,200);
  const cookie = String(landing.headers['set-cookie']).split(';',1)[0]!;
  const csrf = /name="csrf" value="([a-f0-9]{64})"/.exec(landing.body)![1]!;
  const post = (token:string, extra:Record<string,string>={}, headers:Record<string,string>={}) =>
    r.app.inject({method:'POST',url:recoveryPath,headers:{origin:'http://localhost:3000',cookie,...headers},
      payload:{csrf,token,password:newPassword,passwordConfirmation:newPassword,...extra}});
  return {...r,account:player,manage,issue,post};
}

test('owner-assisted recovery preserves the character, wallet and unrelated accounts and revokes all old sessions', {skip:!testDatabaseUrl}, async t => {
  const r = await fixture(t);
  const other = await r.player('Other Knight');
  const oldLogin = await authenticate(r.db,r.account.username,oldPassword);
  const oldSessions = await Promise.all([createSession(r.db,oldLogin),createSession(r.db,oldLogin)]);
  const snapshot = async () => (await r.db.query(`
    SELECT to_jsonb(c) AS character,to_jsonb(w) AS wallet
    FROM characters c JOIN wallets w ON w.character_id=c.id WHERE c.id=$1`, [r.account.characterId])).rows;
  const before = await snapshot();
  const token = await r.issue();
  const preview = await r.app.inject({method:'HEAD',url:recoveryPath});
  assert.equal(preview.statusCode,200);
  assert.equal(preview.headers['cache-control'],'no-store');
  assert.equal(preview.headers['referrer-policy'],'no-referrer');
  assert.equal((await r.app.inject({url:recoveryPath})).body.includes(token),false);
  const stored = (await r.db.query(`SELECT token_hash,csrf_token,
    extract(epoch from expires_at-created_at)::float AS seconds FROM sessions
    WHERE account_id=$1 AND csrf_token LIKE 'password-recovery:%'`, [r.account.accountId])).rows[0]!;
  assert.match(stored.token_hash,/^[a-f0-9]{64}$/);
  assert.notEqual(stored.token_hash,tokenHash(token));
  assert.ok(stored.seconds >= 1799 && stored.seconds <= 1801);
  // Recovery values and persisted digests cannot authenticate as session cookies.
  assert.equal(await findSession(r.db,token),null);
  assert.equal(await findSession(r.db,stored.token_hash),null);
  assert.equal((await r.post(token,{csrf:'invalid'})).statusCode,403);
  assert.equal((await r.post(token,{}, {origin:'https://untrusted.example'})).statusCode,403);
  assert.equal((await r.post(token,{passwordConfirmation:'Different password'})).json().error.code,'RECOVERY_PASSWORD_MISMATCH');
  assert.equal((await r.post(token)).statusCode,204);
  assert.equal((await r.post(token)).json().error.code,'RECOVERY_LINK_INVALID');
  assert.deepEqual(await snapshot(),before);
  for (const session of oldSessions) assert.equal(await findSession(r.db,session.token),null);
  assert.equal((await r.app.inject({url:'/api/v1/me',headers:{cookie:other.cookie}})).statusCode,200);
  await assert.rejects(authenticate(r.db,r.account.username,oldPassword),{code:'INVALID_CREDENTIALS'});
  const valid = await authenticate(r.db,r.account.username,newPassword);
  assert.equal(valid.accountId,r.account.accountId);
  assert.match(valid.verifiedPasswordHash,/^\$argon2id\$/);
  await assert.rejects(createSession(r.db,oldLogin),{code:'INVALID_CREDENTIALS'});
  await assert.rejects(requestAccountDeletion(r.db,oldLogin.accountId,oldLogin.verifiedPasswordHash),{code:'INVALID_CREDENTIALS'});
  assert.equal((await r.db.query('SELECT count(*)::int AS n FROM account_deletion_requests')).rows[0]!.n,0);
});

test('issuance requires the private operator context and exact eligible UUID at issuance and redemption', {skip:!testDatabaseUrl}, async t => {
  const r = await fixture(t);
  const id = r.account.accountId;
  for (const action of ['issue','issue-24h'] as const) {
    for (const env of [{...ownerEnv,ALLOW_OWNER_PASSWORD_RECOVERY:'0'}, {...ownerEnv,NODE_ENV:'test'}, {...ownerEnv,APP_ORIGIN:'http://recovery.example'}]) {
      await assert.rejects(managePasswordRecovery(r.db,env,action,id,id));
    }
    await assert.rejects(managePasswordRecovery(r.db,ownerEnv,action,id,randomUUID()));
    await assert.rejects(managePasswordRecovery(r.db,ownerEnv,action,randomUUID(),id));
  }
  assert.equal((await r.app.inject({method:'POST',url:'/password-reset/issue',headers:{accept:'application/json'}})).statusCode,403);
  assert.equal((await inspectRecoveryAccount(r.db,ownerEnv,r.account.username)).account_id,id);
  const first = await r.issue();
  await r.db.query('UPDATE accounts SET login_disabled=true WHERE id=$1',[id]);
  await assert.rejects(r.issue(),{code:'RECOVERY_ACCOUNT_UNAVAILABLE'});
  assert.equal((await r.post(first)).json().error.code,'RECOVERY_LINK_INVALID');
  await r.db.query('UPDATE accounts SET login_disabled=false WHERE id=$1',[id]);
  const second = await r.issue();
  await requestAccountDeletion(r.db,id);
  await assert.rejects(r.issue(),{code:'RECOVERY_ACCOUNT_UNAVAILABLE'});
  assert.equal((await r.post(second)).json().error.code,'RECOVERY_LINK_INVALID');
  // A restored row can coexist with a durable erasure record during a
  // fixture's reconciliation test. Recovery must consult the tombstone.
  await r.db.query("DELETE FROM account_deletion_requests WHERE account_id=$1",[id]);
  const beforeErasure = await r.issue();
  await r.db.query(`INSERT INTO account_erasures(operation_id,account_id,character_id,request_id,
    intent_sha256,policy_id,execution_proof,source_scope_sha256,outcome)
    VALUES($1,$2,$3,$4,repeat('a',64),'fixture','{}',repeat('b',64),'erased')`,
    [randomUUID(),id,r.account.characterId,randomUUID()]);
  await assert.rejects(r.issue(),{code:'RECOVERY_ACCOUNT_UNAVAILABLE'});
  assert.equal((await r.post(beforeErasure)).json().error.code,'RECOVERY_LINK_INVALID');
});

test('the explicit 24-hour recovery is revocable, replaces the previous link and redeems once', {skip:!testDatabaseUrl}, async t => {
  const r = await fixture(t);
  const previous = await r.issue();
  const id = r.account.accountId;
  const extended = await r.issue(id, 'issue-24h');
  const {rows:[stored]} = await r.db.query(`SELECT extract(epoch from expires_at-created_at)::float AS seconds
    FROM sessions WHERE account_id=$1 AND csrf_token LIKE 'password-recovery:%'`, [id]);
  assert.ok(stored!.seconds >= 86399 && stored!.seconds <= 86401);
  assert.equal((await r.post(previous)).json().error.code,'RECOVERY_LINK_INVALID');
  assert.equal((await r.manage('revoke')).revoked,1);
  assert.equal((await r.post(extended)).json().error.code,'RECOVERY_LINK_INVALID');
  const fresh = await r.issue(id, 'issue-24h');
  assert.equal((await r.post(fresh)).statusCode,204);
  assert.equal((await r.post(fresh)).json().error.code,'RECOVERY_LINK_INVALID');
});

test('expired, reissued, revoked and logically restored recovery records are rejected', {skip:!testDatabaseUrl}, async t => {
  const r = await fixture(t);
  const first = await r.issue();
  const second = await r.issue();
  assert.equal((await r.post(first)).json().error.code,'RECOVERY_LINK_INVALID');
  const revoked = await r.manage('revoke');
  assert.equal(revoked.revoked,1);
  assert.equal((await r.post(second)).json().error.code,'RECOVERY_LINK_INVALID');
  const expired = await r.issue();
  await r.db.query(`UPDATE sessions SET expires_at=clock_timestamp()-interval '1 second',
    csrf_token='password-recovery:'||pg_current_xact_id()::xid::text WHERE csrf_token LIKE 'password-recovery:%'`);
  assert.equal((await r.post(expired)).json().error.code,'RECOVERY_LINK_INVALID');
  const restored = await r.issue();
  const saved = (await r.db.query(`DELETE FROM sessions WHERE csrf_token LIKE 'password-recovery:%'
    RETURNING token_hash,account_id,csrf_token,expires_at`)).rows[0]!;
  await r.db.query('INSERT INTO sessions(token_hash,account_id,csrf_token,expires_at) VALUES($1,$2,$3,$4)',
    [saved.token_hash,saved.account_id,saved.csrf_token,saved.expires_at]);
  assert.equal((await r.post(restored)).json().error.code,'RECOVERY_LINK_INVALID');
  assert.equal((await authenticate(r.db,r.account.username,oldPassword)).accountId,r.account.accountId);
});

test('concurrent redemption commits once and racing old-password sessions cannot survive it', {skip:!testDatabaseUrl}, async t => {
  const r = await fixture(t);
  const ticket = await authenticate(r.db,r.account.username,oldPassword);
  const token = await r.issue();
  const [one,two,login] = await Promise.all([
    r.post(token),r.post(token),createSession(r.db,ticket).catch(error => {
      assert.equal(error.code,'INVALID_CREDENTIALS');
      return null;
    }),
  ]);
  assert.deepEqual([one.statusCode,two.statusCode].sort(),[204,400]);
  if (login) assert.equal(await findSession(r.db,login.token),null);
  assert.equal((await r.db.query('SELECT count(*)::int AS n FROM sessions WHERE account_id=$1',[r.account.accountId])).rows[0]!.n,0);
});

test('redemption rate limiting applies before further recovery attempts', {skip:!testDatabaseUrl}, async t => {
  const r = await fixture(t);
  for (let i=0;i<10;i++) assert.equal((await r.post(randomBytes(32).toString('base64url'))).statusCode,400);
  assert.equal((await r.post(await r.issue())).statusCode,429);
});
