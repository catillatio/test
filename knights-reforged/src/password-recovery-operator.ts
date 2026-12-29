import {constants, createPublicKey, publicEncrypt, type KeyObject} from 'node:crypto';
import {loadConfig} from './config.js';
import {createDatabase, type Database} from './db.js';
import {assertInstalledRulesets} from './migrate.js';
import {requireRailwayOperator} from './operator.js';
import {inspectRecoveryAccount, managePasswordRecovery} from './password-recovery.js';

const [action, identity, confirmation, recipient, ...extra] = process.argv.slice(2);
const issuing = action === 'issue' || action === 'issue-24h';
let db: Database | undefined;
try {
  // This existing JS deployment guard is packaged beside dist/ in the image.
  const {validateDeploymentEnvironment} = await import(new URL('../deployment/environment.mjs',import.meta.url).href);
  validateDeploymentEnvironment();
  requireRailwayOperator(process.env);
  if (process.env.ALLOW_OWNER_PASSWORD_RECOVERY !== '1') throw new Error('Owner confirmation required');
  if (extra.length || !(
    (action === 'inspect' && identity && !confirmation && !recipient) ||
    (issuing && identity && identity === confirmation && recipient) ||
    (action === 'revoke' && identity && identity === confirmation && !recipient)
  )) throw new Error('Unexpected operation');
  let key: KeyObject | undefined;
  if (issuing) {
    if (!recipient || !/^[A-Za-z0-9+/=]{400,800}$/.test(recipient)) throw new Error('Expected a public delivery key');
    key = createPublicKey({key:Buffer.from(recipient,'base64'),format:'der',type:'spki'});
    // Preflight the recipient and URL length before changing any authorization.
    const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
    if (key.asymmetricKeyType !== 'rsa' || ![3072,4096].includes(bits) ||
      Buffer.byteLength(process.env.APP_ORIGIN ?? '') + 60 > bits / 8 - 66) {
      throw new Error('Unsupported RSA delivery key or URL length');
    }
  }
  const config = loadConfig();
  db = createDatabase(config.databaseUrl);
  await assertInstalledRulesets(db);
  if (action === 'inspect') {
    console.log(JSON.stringify(await inspectRecoveryAccount(db,process.env,identity)));
  } else {
    if (confirmation === undefined) throw new Error('Missing UUID confirmation');
    const result = await managePasswordRecovery(db,process.env,action,identity,confirmation);
    if (result.link === undefined) {
      console.log(JSON.stringify({event:'owner_password_recovery_revoked',...result}));
    } else {
      if (!key) throw new Error('Missing delivery key');
      const encryptedLink = publicEncrypt({
        key,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256',
      },Buffer.from(result.link)).toString('base64');
      console.log(JSON.stringify({event:'owner_password_recovery_issued',accountId:result.accountId,expiresAt:result.expiresAt,encryptedLink}));
    }
  }
} catch {
  // Never print driver errors, connection configuration, recipient data or raw links.
  console.error('Password recovery command stopped. Check the private operator session, exact confirmed account, eligibility and delivery key.');
  process.exitCode = 1;
} finally {
  await db?.end();
}
