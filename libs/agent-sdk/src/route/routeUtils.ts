import { HANDOFF_SESSION_QUERY } from '@pantomime/agent-protocol';

/**
 * 识别 SPA Hash 路由（仅 `#/` 或 `#!/` 开头视为路由；普通页内锚点如 `#section` 返回 null）。
 */
export function extractSpaHashRoute(hash: string): string | null {
  if (hash.startsWith('#/')) return hash.slice(1);
  if (hash.startsWith('#!/')) return hash.slice(2);
  return null;
}

/** 当前窗口是否处于 `#/...` 或 `#!/...` Hash 路由模式 */
export function isSpaHashRoutingLocation(
  loc: Pick<Location, 'hash'> | undefined = typeof window !== 'undefined'
    ? window.location
    : undefined,
): boolean {
  if (!loc) return false;
  return extractSpaHashRoute(loc.hash || '') !== null;
}

function normalizePathAndSearch(rawTarget: string): string {
  const withoutAnchor = rawTarget.split('#')[0] || '';
  const q = withoutAnchor.indexOf('?');
  const rawPath = q >= 0 ? withoutAnchor.slice(0, q) : withoutAnchor;
  const search = q >= 0 ? withoutAnchor.slice(q) : '';
  const withLeading = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const cleanPath = withLeading.replace(/\/+$/, '') || '/';
  return `${cleanPath}${search}`;
}

/**
 * 规范化逻辑路由为 `/path` 或 `/path?query`（去掉末尾 `/`；解包 `#/...` 与 `#!/...`；忽略普通 `#anchor`）。
 */
export function normalizeRoute(route: string): string {
  const trimmed = (route || '').trim();
  if (!trimmed) return '/';

  const directHash = extractSpaHashRoute(trimmed);
  if (directHash !== null) {
    return normalizePathAndSearch(directHash);
  }

  const hashIdx = trimmed.indexOf('#');
  if (hashIdx >= 0) {
    const embeddedHash = extractSpaHashRoute(trimmed.slice(hashIdx));
    if (embeddedHash !== null) {
      return normalizePathAndSearch(embeddedHash);
    }
  }

  try {
    const u = new URL(trimmed, 'http://local.invalid');
    const path = u.pathname.replace(/\/+$/, '') || '/';
    return `${path}${u.search}`;
  } catch {
    return normalizePathAndSearch(trimmed);
  }
}

/**
 * 读取当前页面逻辑路由：
 * 1) 优先调用宿主传入的 `getRoute()`；
 * 2) 否则若 `location.hash` 为 `#/...` 或 `#!/...`，提取 Hash 内路径与查询串；
 * 3) 默认回退 `location.pathname + location.search`。
 */
export function resolveCurrentRoute(getRoute?: () => string): string {
  if (getRoute) {
    try {
      const custom = getRoute();
      if (typeof custom === 'string' && custom.trim()) {
        return normalizeRoute(custom);
      }
    } catch {
      /* 宿主回调异常时回退默认路由识别 */
    }
  }
  if (typeof location === 'undefined') return '/';
  try {
    const hashRoute = extractSpaHashRoute(location.hash || '');
    if (hashRoute !== null) {
      return normalizeRoute(hashRoute);
    }
    return normalizeRoute((location.pathname || '/') + (location.search || ''));
  } catch {
    return '/';
  }
}

/**
 * 从当前 URL 读取跨页接力参数 `pantomime_session`（同时兼容外层 search 与 `#/path?pantomime_session=...`）。
 */
export function readHandoffSessionFromLocation(): string | null {
  if (typeof location === 'undefined') return null;
  try {
    const outer = new URL(location.href).searchParams.get(
      HANDOFF_SESSION_QUERY,
    );
    if (outer) return outer;
  } catch {
    /* ignore */
  }
  try {
    const hashRoute = extractSpaHashRoute(location.hash || '');
    if (hashRoute) {
      const u = new URL(hashRoute, 'http://local.invalid');
      return u.searchParams.get(HANDOFF_SESSION_QUERY);
    }
  } catch {
    /* ignore */
  }
  return null;
}
