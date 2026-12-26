import {communityPolicyVersion} from './community-policy.js';
import {authenticationAttempt} from './security.js';
import {assertAccountNotErased,privacySchema} from './privacy/gate.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { hash, verify, Algorithm } from '@node-rs/argon2';
import { z } from 'zod';
import { type Database, transaction, type Sql } from './db.js';
import { GameError } from './errors.js';
import {initializeProgressionEpoch} from './expansion-activation.js';
import { rules } from './rules.js';
import { alpha } from './alpha-rules.js';
import {normalizeDisplayName,checkNewContent,ContentPolicyError,recordContentRejection} from './content-policy.js';

export const accountPassword = z.string().min(12, 'Use at least 12 characters.').max(128);
export const registration = z.object({
  username: z.string().trim().toLowerCase().regex(/^[a-z0-9_]{3,24}$/, 'Use 3–24 lowercase letters, numbers, or underscores.').refine(value=>!value.startsWith('erased_'),'That account prefix is reserved.'),
  name: z.string().max(512).transform((value,context)=>{try{return normalizeDisplayName(value);}catch(error){context.addIssue({code:'custom',message:(error as Error).message});return z.NEVER;}}),
  password: accountPassword,
});
const passwordOptions = { algorithm: Algorithm.Argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 };
export const hashPassword=(password:string)=>hash(password,passwordOptions);
export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
export interface Session { token_hash: string; csrf_token: string; account_id: string | null; username?: string; }

export async function registerAccount(db: Database, input: unknown, options:{soundEnabled?:boolean;communityPolicy?:string}={}) {
  if(options.communityPolicy!==undefined&&options.communityPolicy!==communityPolicyVersion)throw new GameError('COMMUNITY_TERMS_REQUIRED','Accept the current Terms and Community Guidelines before creating a public character.',409);
  const parsed = registration.safeParse(input);
  if (!parsed.success) throw new GameError('INVALID_ACCOUNT', parsed.error.issues[0]?.message ?? 'Invalid account.');
  const { username, name, password } = parsed.data;
  try{checkNewContent(name,'name');}catch(error){if(error instanceof ContentPolicyError)await recordContentRejection(db,null,error);throw error;}
  const passwordHash = await hashPassword(password);
  const accountId = randomUUID();
  const characterId = randomUUID();
  try {
    await transaction(db, async client => {
      await client.query('INSERT INTO accounts(id,username,password_hash) VALUES($1,$2,$3)', [accountId, username, passwordHash]);
      await client.query('INSERT INTO characters(id,account_id,name) VALUES($1,$2,$3)', [characterId, accountId, name]);
      if(options.communityPolicy)await client.query('INSERT INTO community_policy_acceptances(character_id,policy_version) VALUES($1,$2)',[characterId,communityPolicyVersion]);
      await client.query('INSERT INTO wallets(character_id,balance) VALUES($1,$2)', [characterId, alpha.startingGold]);
      await client.query('INSERT INTO army_stacks(character_id,unit_definition_id,quantity) VALUES($1,$2,0)', [characterId, rules.unit.id]);
      // New humans opt into action sounds, subject to the browser gesture gate.
      // Existing preference rows and the legacy muted fallback remain untouched.
      if(options.soundEnabled)await client.query('INSERT INTO sound_preferences(character_id,enabled,volume) VALUES($1,true,55)', [characterId]);
      await initializeProgressionEpoch(client,characterId);
      const ledgerId = randomUUID();
      await client.query('INSERT INTO economy_transactions(id,reason,ruleset_id) VALUES($1,$2,$3)', [ledgerId, 'starting_grant', alpha.id]);
      await client.query('INSERT INTO economy_entries(id,transaction_id,character_id,amount,balance_after) VALUES($1,$2,$3,$4,$4)',
        [randomUUID(), ledgerId, characterId, alpha.startingGold]);
    });
  } catch (error) {
    if ((error as {code?: string}).code === '23505') throw new GameError('REGISTRATION_UNAVAILABLE', 'Registration could not be completed with those details. Try different details or sign in.', 409);
    throw error;
  }
  return { accountId, characterId, username };
}

let dummyHash: Promise<string> | undefined;
export async function authenticate(db: Database, username: unknown, password: unknown) {
  // Every password-verification caller shares the existing durable login budget.
  // Charge before validation, as login historically did; failures must commit.
  await authenticationAttempt(db,'login',username);
  if (typeof username !== 'string' || typeof password !== 'string' || password.length > 128) {
    throw new GameError('INVALID_CREDENTIALS', 'Account name or password is incorrect.', 401);
  }
  const account = (await db.query('SELECT * FROM accounts WHERE username=$1', [username.trim().toLowerCase()])).rows[0];
  dummyHash ??= hash(randomBytes(32).toString('hex'), passwordOptions);
  const valid = await verify(account?.password_hash ?? await dummyHash, password).catch(() => false);
  if (!account || !valid || account.login_disabled) throw new GameError('INVALID_CREDENTIALS', 'Account name or password is incorrect.', 401);
  await assertAccountNotErased(db,account.id);
  return { accountId: account.id as string, username: account.username as string, verifiedPasswordHash: account.password_hash as string };
}

export async function lockCurrentCredential(sql: Sql, accountId: string, verifiedPasswordHash: string) {
  const account = (await sql.query('SELECT login_disabled,password_hash FROM accounts WHERE id=$1 FOR UPDATE', [accountId])).rows[0];
  if (!account || account.login_disabled || account.password_hash !== verifiedPasswordHash) {
    throw new GameError('INVALID_CREDENTIALS', 'Account name or password is incorrect.', 401);
  }
}

type VerifiedLogin = Awaited<ReturnType<typeof authenticate>>;
export async function createSession(db: Database, account: VerifiedLogin | string | null, oldHash?: string) {
  const accountId = typeof account === 'object' && account ? account.accountId : account;
  const token = randomBytes(32).toString('hex');
  const csrf = randomBytes(32).toString('hex');
  const session: Session = { token_hash: tokenHash(token), csrf_token: csrf, account_id: accountId };
  await transaction(db, async client => {
    if (account && typeof account === 'object') await lockCurrentCredential(client, account.accountId, account.verifiedPasswordHash);
    if(accountId)await assertAccountNotErased(client,accountId);
    if (oldHash) await client.query('DELETE FROM sessions WHERE token_hash=$1', [oldHash]);
    await client.query("INSERT INTO sessions(token_hash,account_id,csrf_token,expires_at) VALUES($1,$2,$3,now()+($4::integer * interval '1 day'))",
      [session.token_hash, accountId, csrf, accountId ? 30 : 1]);
  });
  return { token, session };
}

export async function findSession(sql: Sql, token: string | undefined): Promise<Session | null> {
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const erased=await privacySchema(sql);
  const row = (await sql.query<Session>(`SELECT s.token_hash,s.account_id,s.csrf_token,a.username FROM sessions s
    LEFT JOIN accounts a ON a.id=s.account_id
    WHERE s.token_hash=$1 AND s.expires_at>now() AND s.csrf_token NOT LIKE 'password-recovery:%'
      AND (s.account_id IS NULL OR (NOT a.login_disabled AND s.last_seen_at>now()-interval '7 days' ${erased?'AND NOT EXISTS(SELECT 1 FROM account_erasures e WHERE e.account_id=a.id)':''}))`, [tokenHash(token)])).rows[0];
  if (!row) return null;
  await sql.query("UPDATE sessions SET last_seen_at=now() WHERE token_hash=$1 AND last_seen_at<now()-interval '5 minutes'", [row.token_hash]);
  return row;
}
