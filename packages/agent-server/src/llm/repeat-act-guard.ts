import type {
  AgentAct,
  ChatRequest,
  ChatResponse,
  PageSnapshot,
} from '@pantomime/agent-protocol';
import type { RouteIntent } from '../runtime/intent-router';
import { applyExploreFallback } from './explore-fallback';

/**
 * 同一 uid 已成功 click/hover 过，本轮又点同一 uid → 强制换候选，避免搜索框空转。
 * 若页面上已能看出目标结果（如日期已改到位），则直接 done，避免误报失败。
 */
export function applyRepeatActGuard(
  request: ChatRequest,
  intent: RouteIntent,
  response: ChatResponse,
): ChatResponse {
  if (intent !== 'operate' && intent !== 'navigate') return response;
  if (response.decision.type !== 'act') return response;

  const act = response.decision.act;
  if (!act?.uid) return response;
  if (act.action !== 'click' && act.action !== 'hover') return response;

  const history = request.context?.loop?.history ?? [];
  const sameCount = countSuccessfulUidUses(history, act.uid);
  if (sameCount < 1) return response;

  const alreadyDone = goalLooksAlreadySatisfied(
    request.message,
    request.context?.snapshot,
  );
  if (alreadyDone) {
    return {
      decision: {
        type: 'done',
        summary: '目标内容已在页面上生效',
        completion: 'verified',
      },
      reply: alreadyDone,
    };
  }

  const fakeAsk: ChatResponse = {
    decision: {
      type: 'ask',
      question: '同一入口多次无效，换个控件继续',
      missingParams: [],
    },
    reply: `「${act.description || act.uid}」已试过，换个方式继续。`,
  };
  const explored = applyExploreFallback(request, intent, fakeAsk);
  if (
    explored.decision.type === 'act' &&
    explored.decision.act?.uid &&
    explored.decision.act.uid !== act.uid
  ) {
    return {
      ...explored,
      reply:
        explored.reply?.trim() || '刚才那个入口没有进展，我换一个控件继续。',
    };
  }

  return {
    decision: {
      type: 'ask',
      question:
        '当前页多次尝试同一入口仍无进展，请指出正确按钮，或刷新后再试。',
      missingParams: [],
    },
    reply:
      '我多次点击同一入口没有进展。请指出正确的按钮位置，或刷新页面后让我继续。',
  };
}

export function countSuccessfulUidUses(
  history: Array<{ act: AgentAct; ok: boolean }>,
  uid: string,
): number {
  return history.filter(
    (h) =>
      h.ok &&
      h.act.uid === uid &&
      (h.act.action === 'click' || h.act.action === 'hover'),
  ).length;
}

/**
 * 从用户目标抽出日期片段，若当前页可见文案已覆盖这些目标，返回完成话术。
 */
export function goalLooksAlreadySatisfied(
  goal: string,
  snapshot: PageSnapshot | undefined,
): string | null {
  if (!goal?.trim() || !snapshot) return null;
  const corpus = buildSnapshotCorpus(snapshot);
  if (!corpus) return null;

  const dateTokens = extractGoalDateTokens(goal);
  if (dateTokens.length >= 2) {
    const matched = dateTokens.filter((t) => corpusIncludesDate(corpus, t));
    if (matched.length >= 2) {
      const shown = matched
        .slice(0, 2)
        .map((t) => `${t.year}-${t.month}`)
        .join(' 至 ');
      return `页面上已经是 ${shown}，这次修改看起来已经生效了。`;
    }
  }

  return null;
}

interface DateToken {
  year: string;
  month: string;
}

function extractGoalDateTokens(goal: string): DateToken[] {
  const out: DateToken[] = [];
  const re =
    /(?:(20|19)?(\d{2})\s*[-/.年]\s*(\d{1,2})\s*月?|(20|19)(\d{2})\s*年\s*(\d{1,2})\s*月)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(goal))) {
    let year = '';
    let month = '';
    if (m[3] != null && m[2] != null) {
      const yy = m[2];
      const century = m[1] || (Number(yy) > 50 ? '19' : '20');
      year = `${century}${yy}`;
      month = String(Number(m[3])).padStart(2, '0');
    } else if (m[6] != null && m[5] != null) {
      year = `${m[4] || '20'}${m[5]}`;
      month = String(Number(m[6])).padStart(2, '0');
    }
    if (year && month) out.push({ year, month });
  }

  // 兜底：18 年 9 月 / 22年6月（允许中间空格）
  const loose = /(\d{2,4})\s*年\s*(\d{1,2})\s*月/g;
  while ((m = loose.exec(goal))) {
    const raw = m[1]!;
    const year =
      raw.length === 4
        ? raw
        : `${Number(raw) > 50 ? '19' : '20'}${raw.padStart(2, '0').slice(-2)}`;
    const month = String(Number(m[2])).padStart(2, '0');
    if (!out.some((t) => t.year === year && t.month === month)) {
      out.push({ year, month });
    }
  }
  return out;
}

function corpusIncludesDate(corpus: string, token: DateToken): boolean {
  const y = token.year;
  const m = token.month;
  const mNum = String(Number(m));
  const forms = [
    `${y}-${m}`,
    `${y}/${m}`,
    `${y}.${m}`,
    `${y}年${m}月`,
    `${y}年${mNum}月`,
    `${y}-${mNum}`,
    `${y}/${mNum}`,
  ];
  return forms.some((f) => corpus.includes(f));
}

function buildSnapshotCorpus(snapshot: PageSnapshot): string {
  const parts: string[] = [];
  if (snapshot.title) parts.push(snapshot.title);
  if (Array.isArray(snapshot.textOutline)) {
    parts.push(snapshot.textOutline.join('\n'));
  }
  for (const n of snapshot.tree ?? []) {
    if (n.name) parts.push(n.name);
    if (n.value) parts.push(String(n.value));
  }
  for (const r of snapshot.regions ?? []) {
    if (r.name) parts.push(r.name);
    for (const a of r.actions ?? []) {
      if (a.name) parts.push(a.name);
    }
  }
  return parts.join('\n');
}
