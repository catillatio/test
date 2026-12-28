import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {expansionLock} from '../../dist/expansion-contract.js';
import {digest,privateDatabase,sha,uuid} from './protocol.mjs';
import {imageDigest,imageRepository} from './image-policy.mjs';
import {applicationCatalogSql,readApplicationCatalogDigest,withApplicationSnapshot} from './application-catalog.mjs';

const maxVerifierCharacters=64_000;
export const applicationCatalogVariables=Object.freeze(['DATABASE_URL']);

function checkedScope(input){
 const fields=['deploymentId','environmentId','image','inspectorSha','liveSha','projectId','serviceId','sourceDatabase','sourceHost'];
 assert.deepEqual(Object.keys(input??{}).sort(),fields);
 for(const field of ['projectId','environmentId','serviceId','deploymentId'])assert.match(input[field],uuid);
 for(const field of ['liveSha','inspectorSha'])assert.match(input[field],sha);
 assert.ok(input.image.startsWith(imageRepository+'@'));
 assert.match(input.image.slice(imageRepository.length+1),imageDigest);
 assert.match(input.sourceHost,/^[a-z0-9.-]+\.railway\.internal$/);
 assert.match(input.sourceDatabase,/^[a-zA-Z0-9_-]{1,63}$/);
 assert.ok(!input.sourceDatabase.endsWith('_restore_test'));
 return Object.fromEntries(fields.map(field=>[field,input[field]]));
}

export function buildApplicationCatalog({scope}){
 const binding=checkedScope(scope);
 // The output is plain reviewable JavaScript. It includes the exact
 // production query and read-only snapshot helper without runtime imports
 // from the repository, an installed package, or the public network.
 assert.doesNotMatch(applicationCatalogSql,/[\\`]|\$\{/);
 const source=`import assert from 'node:assert/strict';
import process from 'node:process';

const scope = ${JSON.stringify(binding,null,2)};
const expansionLock = ${expansionLock};
const digest = ${digest.toString()};

// Exact shared PostgreSQL catalog query.
const applicationCatalogSql = \`${applicationCatalogSql}\`;

${privateDatabase.toString()}

${withApplicationSnapshot.toString()}

${readApplicationCatalogDigest.toString()}

let stage = 'DEPLOYMENT_ID_MISSING';
try {
  assert.ok(process.env.REVISION_ID);
  stage = 'DEPLOYMENT_ID_MISMATCH';
  assert.equal(process.env.REVISION_ID, scope.deploymentId);

  stage = 'NATIVE_SQL_UNAVAILABLE';
  assert.equal(typeof globalThis.Bun?.SQL, 'function');

  stage = 'SOURCE_BINDING';
  const database = privateDatabase(process.env.DATABASE_URL);
  assert.equal(database.host, scope.sourceHost);
  assert.equal(database.name, scope.sourceDatabase);

  stage = 'READ_ONLY_CATALOG';
  const pool = new Bun.SQL({
    url: database.url.href,
    max: 1,
    connectionTimeout: 5,
    idleTimeout: 2,
    prepare: false,
    connection: {
      application_name: 'kingdom-live-catalog-observation',
      options: '-c default_transaction_read_only=on -c statement_timeout=20000'
    }
  });
  let reserved, catalogDigest;
  try {
    reserved = await pool.reserve({signal: AbortSignal.timeout(5000)});
    // These queries are fixed by the shared helpers above. When needed,
    // PostgreSQL values are sent as bound parameters, never interpolated.
    const connection = {
      async query(statement, values) {
        const rows = values === undefined ? await reserved.unsafe(statement) : await reserved.unsafe(statement, values);
        return {rows};
      },
      release() {}
    };
    catalogDigest = await withApplicationSnapshot({connect: async () => connection},
      {databaseUrl: database.url.href}, readApplicationCatalogDigest);
  } finally {
    try { await reserved?.close(); } finally { await pool.close({timeout: 0}); }
  }

  console.log(JSON.stringify({protocol: 'kingdom-live-catalog-observation-v1', ...scope, catalogDigest}));
} catch {
  console.error('KINGDOM_CATALOG_BLOCKED ' + stage);
  process.exitCode = 1;
}
`;
 assert.ok(source.length<=maxVerifierCharacters&&Buffer.byteLength(source)<=maxVerifierCharacters);
 return source;
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 try{
  assert.equal(process.argv.length,4);
  const scope=JSON.parse(await readFile(process.argv[2],'utf8'));
  const source=buildApplicationCatalog({scope});
  await writeFile(process.argv[3],source,{flag:'wx',mode:0o600});
  console.log(JSON.stringify({characters:source.length,bytes:Buffer.byteLength(source),sha256:createHash('sha256').update(source).digest('hex')}));
 }catch{
  console.error('KINGDOM_CATALOG_BUILD_BLOCKED');
  process.exitCode=1;
 }
}
