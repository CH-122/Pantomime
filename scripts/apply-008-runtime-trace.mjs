import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(
  path.join(root, 'packages/agent-server/package.json'),
);
const { Client } = require('pg');

const envText = fs.readFileSync(path.join(root, '.env'), 'utf8');
const match = envText.match(/^DATABASE_URL=(.+)$/m);
if (!match) {
  console.error('缺少 DATABASE_URL');
  process.exit(1);
}
const url = match[1].trim().replace(/^['"]|['"]$/g, '');
const sql = fs.readFileSync(
  path.join(root, 'db/init/008_runtime_chat_trace.sql'),
  'utf8',
);

const client = new Client({ connectionString: url });
await client.connect();
try {
  await client.query(sql);
  const r = await client.query(
    `select to_regclass('public.runtime_chat_turns') as turns,
            to_regclass('public.runtime_chat_events') as events`,
  );
  console.log('ok', r.rows[0]);
} finally {
  await client.end();
}
