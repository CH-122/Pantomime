/**
 * 冒烟：健康检查 → 保存草稿 → 发布 → 读取已发布版本
 * 用法：先 docker compose up，再 pnpm smoke:publish
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const baseUrl = process.env.API_BASE_URL ?? 'http://127.0.0.1:8787';
const platformId = 'pantomime';
const draftPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../packages/agent-server/fixtures/pantomime-join-course-draft.json',
);
const draft = JSON.parse(await readFile(draftPath, 'utf8'));

async function request(method, pathname, body) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    throw new Error(`${method} ${pathname} -> ${res.status}: ${text}`);
  }
  return data;
}

const health = await request('GET', '/health');
console.log('健康检查', health);

await request('POST', `/v1/platforms/${platformId}/drafts`, draft);
console.log('草稿已保存', draft.draftId);

const published = await request(
  'POST',
  `/v1/platforms/${platformId}/drafts/${draft.draftId}/publish`,
  { publishedBy: 'smoke' },
);
console.log(
  '已发布',
  published.version,
  published.features.map((f) => f.featureId),
);

const got = await request('GET', `/v1/platforms/${platformId}/published`);
if (got.version !== published.version) {
  throw new Error('已发布版本不一致');
}
console.log('冒烟通过');
