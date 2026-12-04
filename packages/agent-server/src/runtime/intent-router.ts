/**
 * 意图类型与规则兜底。
 * 有 OpenAI 时由 LlmService 语义分类；本文件仅在无 key / LLM 失败时使用。
 */

export type RouteIntent =
  | 'describe_page' // 当前页有什么、有哪些内容/按钮
  | 'operate' // 代操作：点击、填写、提交等
  | 'navigate' // 打开/跳转某页
  | 'chat' // 闲聊、平台整体能力，或与当前页无关
  | 'unknown';

export interface RouteResult {
  intent: RouteIntent;
  confidence: number;
  reason: string;
  /** rules=正则兜底；llm=模型分类 */
  source: 'rules' | 'llm';
}

const INTENT_SET = new Set<RouteIntent>([
  'describe_page',
  'operate',
  'navigate',
  'chat',
  'unknown',
]);

export function isRouteIntent(value: unknown): value is RouteIntent {
  return typeof value === 'string' && INTENT_SET.has(value as RouteIntent);
}

export function parseRouteIntent(value: unknown): RouteIntent | null {
  if (!isRouteIntent(value)) return null;
  return value;
}

/** 规则兜底：关键词/正则，仅无 LLM 时使用 */
export function routeIntentByRules(message: string): RouteResult {
  const text = message.trim();
  if (!text) {
    return {
      intent: 'unknown',
      confidence: 0,
      reason: '空消息',
      source: 'rules',
    };
  }

  if (isDescribePage(text)) {
    return {
      intent: 'describe_page',
      confidence: 0.75,
      reason: '规则：询问当前页内容',
      source: 'rules',
    };
  }

  if (isPlatformCapabilityChat(text)) {
    return {
      intent: 'chat',
      confidence: 0.7,
      reason: '规则：询问平台/产品整体能力',
      source: 'rules',
    };
  }

  if (isNavigate(text)) {
    return {
      intent: 'navigate',
      confidence: 0.65,
      reason: '规则：打开或跳转页面',
      source: 'rules',
    };
  }

  if (isOperate(text)) {
    return {
      intent: 'operate',
      confidence: 0.7,
      reason: '规则：代为执行页面操作',
      source: 'rules',
    };
  }

  if (isOffTopicChat(text)) {
    return {
      intent: 'chat',
      confidence: 0.6,
      reason: '规则：与当前页无关',
      source: 'rules',
    };
  }

  return {
    intent: 'operate',
    confidence: 0.35,
    reason: '规则：未命中明确模式，默认操作链',
    source: 'rules',
  };
}

/** @deprecated 使用 routeIntentByRules；保留别名避免旧引用 */
export const routeIntent = routeIntentByRules;

/** 平台/产品整体能力概览（非本页巡检） */
function isPlatformCapabilityChat(text: string): boolean {
  if (/(当前|这个|该|本)(页面|页|界面)/.test(text)) return false;
  return (
    /(平台|产品|系统|网站).{0,12}(有哪些|有什么|具备|能做).{0,12}(功能|能力|什么)/.test(
      text,
    ) ||
    /(有哪些|有什么|具备).{0,8}(功能|能力).{0,12}(平台|产品|系统)/.test(
      text,
    ) ||
    /(这个|该|本)?平台.{0,8}(功能|能力|能做什么)/.test(text)
  );
}

function isDescribePage(text: string): boolean {
  // 平台/产品整体能力概览 → 交给 chat，勿当本页巡检
  if (isPlatformCapabilityChat(text)) return false;
  const patterns = [
    /当前(页面|页|界面)?(上|里|中)?(有什么|有哪些|是什么|什么内容|什么功能)/,
    /(这个|该|本)(页面|页|界面)(上|里|中)?(有什么|有哪些|是什么)/,
    /(页面|界面)(上|里)?(有哪些|有什么)(按钮|控件|入口|功能|内容|操作)/,
    /(有哪些|有什么)(按钮|控件|可操作|能点)/,
    /(描述|介绍|看看|看一下|讲讲).{0,8}(页面|界面|当前页)/,
    /(页面|界面).{0,8}(描述|介绍|概况|摘要)/,
    /what('?s| is) on (this|the) page/i,
    /describe (this|the) page/i,
  ];
  return patterns.some((re) => re.test(text));
}

function isNavigate(text: string): boolean {
  if (/打开\s*[/]/.test(text)) return true;
  if (/(跳转|前往|进入)\s*(到)?\s*(页面|页|路由)?/.test(text)) return true;
  if (
    /打开.{0,10}(页面|页)/.test(text) &&
    !/(提交|搜索|填写|点击)/.test(text)
  ) {
    return true;
  }
  return false;
}

/** 无 LLM 时的极简兜底；业务语义交给意图模型，不在此堆宿主词表 */
function isOperate(text: string): boolean {
  const patterns = [
    /帮我/,
    /(点击|点一下|按下)/,
    /(填写|填入|输入)/,
    /(提交|确认执行)/,
    /(搜索|查找).{0,12}/,
    /(执行|操作一下|代我)/,
  ];
  return patterns.some((re) => re.test(text));
}

function isOffTopicChat(text: string): boolean {
  const patterns = [
    /今天天气/,
    /你是谁/,
    /你好[啊呀吗]?$/,
    /^谢谢/,
    /讲个笑话/,
    /什么是人工智能/,
  ];
  return patterns.some((re) => re.test(text));
}
