import {randomBytes} from 'node:crypto';
import {z} from 'zod';
import {accountPassword, hashPassword, tokenHash} from './auth.js';
import {transaction, type Database, type Sql} from './db.js';
import {GameError} from './errors.js';
import {requireRailwayOperator} from './operator.js';
import {privacySchema} from './privacy/gate.js';

export const passwordRecoveryPath = '/password-reset';
const marker = 'password-recovery:';
const tokenFormat = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const accountUuid = z.uuid();
const ineligible = () => new GameError('RECOVERY_ACCOUNT_UNAVAILABLE', 'An eligible account could not be identified uniquely.', 404);
const invalidLink = () => new GameError('RECOVERY_LINK_INVALID', 'This link is invalid, expired or already used. Ask the owner for a new one.', 400);

// Reuse the private, account-scoped session store and its existing erasure,
// expiry and indexes. The reserved non-hex marker is never a browser session.
// The digest binds to the exact database and postmaster lifetime. A physical
// restore starts another postmaster. A logical restore writes a new tuple
// xmin even when it happens in the original database and postmaster.
const boundDigest = `encode(sha256(convert_to(
  'owner-password-recovery-v1:' || $1 || ':' || extract(epoch from pg_postmaster_start_time())::text
  || ':' || (SELECT oid::text FROM pg_database WHERE datname=current_database()),'UTF8')),'hex')::char(64)`;
const liveRecovery = `token_hash=${boundDigest} AND csrf_token=('${marker}' || xmin::text)::char(64)
  AND expires_at>clock_timestamp()`;

function authorize(env: NodeJS.ProcessEnv) {
  requireRailwayOperator(env);
  if (env.ALLOW_OWNER_PASSWORD_RECOVERY !== '1') throw new Error('Explicit owner recovery authorization is required.');
}

async function eligibleIdentity(sql: Sql, match: 'id' | 'username', value: string) {
  if (!await privacySchema(sql)) throw ineligible();
  const {rows} = await sql.query<{account_id:string; username:string; character_id:string; character_name:string}>(`
    SELECT a.id AS account_id,a.username,c.id AS character_id,c.name AS character_name
    FROM accounts a JOIN characters c ON c.account_id=a.id
    WHERE a.${match}=$1 AND NOT a.login_disabled
      AND NOT EXISTS(SELECT 1 FROM development_bots b WHERE b.character_id=c.id)
      AND NOT EXISTS(SELECT 1 FROM account_erasures e WHERE e.account_id=a.id)
      AND NOT EXISTS(SELECT 1 FROM account_deletion_requests d WHERE d.account_id=a.id AND d.status='pending')
    LIMIT 2`, [value]);
  if (rows.length !== 1) throw ineligible();
  return rows[0]!;
}

async function lockEligibleAccount(sql: Sql, accountId: string) {
  await sql.query('SELECT id FROM accounts WHERE id=$1 FOR UPDATE', [accountId]);
  return eligibleIdentity(sql, 'id', accountId);
}

export async function inspectRecoveryAccount(db: Database, env: NodeJS.ProcessEnv, username: string) {
  authorize(env);
  const exact = z.string().trim().toLowerCase().regex(/^[a-z0-9_]{3,24}$/).parse(username);
  return transaction(db, sql => eligibleIdentity(sql, 'username', exact), {mode:'read-only'});
}

export async function managePasswordRecovery(
  db: Database, env: NodeJS.ProcessEnv, action: 'issue' | 'issue-24h' | 'revoke', accountId: string, confirmedId: string,
) {
  authorize(env);
  if (!accountUuid.safeParse(accountId).success || accountId !== confirmedId) throw ineligible();
  const origin = new URL(env.APP_ORIGIN ?? '');
  if (origin.protocol !== 'https:' || origin.href !== origin.origin + '/') throw new Error('An exact configured HTTPS application origin is required.');
  return transaction(db, async sql => {
    await lockEligibleAccount(sql, accountId);
    const previous = await sql.query("DELETE FROM sessions WHERE account_id=$1 AND csrf_token LIKE 'password-recovery:%'", [accountId]);
    if (action === 'revoke') return {accountId, revoked:previous.rowCount ?? 0};
    const token = randomBytes(32).toString('base64url');
    const lifetimeMinutes = action === 'issue-24h' ? 1440 : 30;
    const {rows} = await sql.query<{expires_at:Date}>(`INSERT INTO sessions(token_hash,account_id,csrf_token,expires_at)
      VALUES(${boundDigest},$2,'${marker}' || pg_current_xact_id()::xid::text,clock_timestamp()+$3::integer * interval '1 minute')
      RETURNING expires_at`, [tokenHash(token), accountId, lifetimeMinutes]);
    return {accountId, link:origin.origin + passwordRecoveryPath + '#' + token, expiresAt:rows[0]!.expires_at};
  });
}

export async function redeemPasswordRecovery(db: Database, input: Record<string, unknown>) {
  const token = tokenFormat.safeParse(input.token);
  if (!token.success) throw invalidLink();
  const password = accountPassword.safeParse(input.password);
  if (!password.success) throw new GameError('RECOVERY_PASSWORD_INVALID', 'Choose a password of 12–128 characters.');
  if (input.passwordConfirmation !== password.data) throw new GameError('RECOVERY_PASSWORD_MISMATCH', 'The passwords do not match.');
  const digest = tokenHash(token.data);
  return transaction(db, async sql => {
    const {rows} = await sql.query<{account_id:string}>(`SELECT account_id FROM sessions WHERE ${liveRecovery}`, [digest]);
    if (!rows[0]) throw invalidLink();
    const accountId = rows[0].account_id;
    try {
      await lockEligibleAccount(sql, accountId);
    } catch (error) {
      if (error instanceof GameError) throw invalidLink();
      throw error;
    }
    if (!(await sql.query(`DELETE FROM sessions WHERE ${liveRecovery} AND account_id=$2`, [digest, accountId])).rowCount) throw invalidLink();
    await sql.query('UPDATE accounts SET password_hash=$2 WHERE id=$1', [accountId, await hashPassword(password.data)]);
    await sql.query('DELETE FROM sessions WHERE account_id=$1', [accountId]);
    return accountId;
  });
}
