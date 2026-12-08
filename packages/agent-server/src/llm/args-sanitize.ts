const MAX_KEYS = 32;
const MAX_DEPTH = 3;
const MAX_STRING = 500;
const MAX_ARRAY = 32;
const MAX_JSON_BYTES = 4 * 1024;

/**
 * 裁剪进模型 / 回写的 args：限键数、深度、字符串长与总字节。
 */
export function sanitizeArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return {};
  }

  const out: Record<string, unknown> = {};
  let keys = 0;
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (keys >= MAX_KEYS) break;
    const cleanedKey = clip(String(key), 64);
    if (!cleanedKey) continue;
    const cleaned = sanitizeValue(value, 1);
    if (cleaned === undefined) continue;
    out[cleanedKey] = cleaned;
    keys += 1;
  }

  let json = '{}';
  try {
    json = JSON.stringify(out);
  } catch {
    return {};
  }
  if (json.length <= MAX_JSON_BYTES) return out;

  // 超限：按键序丢掉尾部
  const entries = Object.entries(out);
  while (
    entries.length > 1 &&
    JSON.stringify(Object.fromEntries(entries)).length > MAX_JSON_BYTES
  ) {
    entries.pop();
  }
  return Object.fromEntries(entries);
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (value == null) return value;
  if (typeof value === 'string') return clip(value, MAX_STRING);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= MAX_DEPTH) {
    if (typeof value === 'object') return undefined;
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_ARRAY)
      .map((v) => sanitizeValue(v, depth + 1))
      .filter((v) => v !== undefined);
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    let n = 0;
    for (const [k, v] of Object.entries(obj)) {
      if (n >= MAX_KEYS) break;
      const ck = clip(String(k), 64);
      const cv = sanitizeValue(v, depth + 1);
      if (!ck || cv === undefined) continue;
      out[ck] = cv;
      n += 1;
    }
    return out;
  }
  return undefined;
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max);
}
