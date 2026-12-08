/**
 * 手工断言脚本（无 jest）：pnpm --filter @pantomime/agent-server exec ts-node src/knowledge/normalize-chunk-extract.verify.ts
 */
import { normalizeChunkExtract } from './normalize-chunk-extract';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const raw = {
  nodes: [
    {
      kind: 'module',
      title: '门户首页',
      summary: '主站门户',
      confidence: 0.9,
      quote: '门户首页',
    },
    {
      kind: 'page',
      title: '门户首页',
      summary: '主入口',
      confidence: 0.9,
      quote: '页面：门户首页',
      hintedPath: '/home/index',
    },
    {
      kind: 'page',
      title: '继续教育课程详情',
      confidence: 0.85,
      quote: '继续教育课程详情',
      hintedPath: '/home/jxjy_coursedetail',
    },
    {
      kind: 'feature',
      title: '云端实验入口',
      confidence: 0.88,
      quote: '云端实验入口',
    },
    {
      kind: 'feature',
      title: '精品课程入口',
      confidence: 0.88,
      quote: '精品课程入口',
    },
  ],
  edges: [
    {
      fromTitle: '门户首页',
      toTitle: '门户首页',
      rel: 'contains',
      confidence: 0.9,
      quote: '包含',
    },
    {
      fromTitle: '门户首页',
      toTitle: '继续教育课程详情',
      rel: 'contains',
      confidence: 0.9,
      quote: '包含',
    },
    {
      fromTitle: '门户首页',
      toTitle: '云端实验入口',
      rel: 'contains',
      confidence: 0.9,
      quote: '包含',
    },
    {
      fromTitle: '门户首页',
      toTitle: '精品课程入口',
      rel: 'contains',
      confidence: 0.9,
      quote: '包含',
    },
    {
      fromTitle: '门户首页',
      toTitle: '精品课程',
      rel: 'related',
      confidence: 0.85,
      quote: '相关',
    },
    {
      fromTitle: '门户首页',
      toTitle: '云端实验',
      rel: 'related',
      confidence: 0.85,
      quote: '相关',
    },
  ],
};

const bundle = normalizeChunkExtract(raw, 'doc-1', 'chunk-1');
const { nodes, edges } = bundle.graph;

const mod = nodes.find((n) => n.kind === 'module' && n.title === '门户首页');
const page = nodes.find((n) => n.kind === 'page' && n.title === '门户首页');
const featCloud = nodes.find((n) => n.title === '云端实验入口');
const featCourse = nodes.find((n) => n.title === '精品课程入口');
const stubCourse = nodes.find(
  (n) => n.kind === 'module' && n.title === '精品课程',
);
const stubExp = nodes.find(
  (n) => n.kind === 'module' && n.title === '云端实验',
);

assert(mod, '应保留 Module「门户首页」');
assert(page, '应保留 Page「门户首页」');
assert(mod!.id !== page!.id, 'Module/Page 同名须不同 id');
assert(featCloud && featCourse, '入口 Feature 应存在');
assert(stubCourse && stubExp, 'related 缺端应建 module stub');

assert(
  edges.some(
    (e) => e.from === mod!.id && e.to === page!.id && e.rel === 'contains',
  ),
  '应有 Module→Page contains',
);
assert(
  edges.some(
    (e) =>
      e.from === page!.id && e.to === featCloud!.id && e.rel === 'contains',
  ),
  '扁平 Module→Feature 应拆成 Page→Feature',
);
assert(
  edges.some(
    (e) => e.from === mod!.id && e.to === stubCourse!.id && e.rel === 'related',
  ),
  '应有 related→精品课程',
);
assert(
  !edges.some((e) => e.from === mod!.id && e.to === featCloud!.id),
  '不应残留非法 Module→Feature',
);

console.log(
  `ok: nodes=${nodes.length} edges=${edges.length} module/page/features/related stubs preserved`,
);
