import type {
  ActResultStatus,
  AgentAct,
  AgentLoopState,
  LoopCheckpoint,
} from '@pantomime/agent-protocol';

const ACT_RESULT_STATUS = new Set<ActResultStatus>([
  'issued',
  'observed',
  'verified',
  'failed',
]);

function isActResultStatus(value: unknown): value is ActResultStatus {
  return typeof value === 'string' && ACT_RESULT_STATUS.has(value as ActResultStatus);
}

const MAX_CHECKPOINT_BYTES = 256 * 1024;
const MAX_MESSAGES = 80;
const MAX_MESSAGE_TEXT = 2000;
const MAX_GOAL = 2000;
const MAX_ID = 128;
const MAX_ROUTE = 512;
const MAX_LOOP_HISTORY = 48;
const MAX_ARGS_BYTES = 8 * 1024;
const MAX_ACT_FIELD = 500;
const ALLOWED_ACT = new Set([
  'click',
  'fill',
  'navigate',
  'hostInvoke',
  'waitFor',
  'hover',
]);

export class CheckpointValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckpointValidationError';
  }
}

/**
 * 校验并白名单裁剪 checkpoint，防止超大/畸形载荷灌入 Redis。
 */
export function sanitizeCheckpoint(
  sessionId: string,
  raw: unknown,
): LoopCheckpoint {
  if (!raw || typeof raw !== 'object') {
    throw new CheckpointValidationError('invalid checkpoint');
  }
  const body = raw as Record<string, unknown>;

  if (body.v !== 1) {
    throw new CheckpointValidationError('invalid checkpoint version');
  }

  const platformId = asNonEmptyString(body.platformId, 'platformId', MAX_ID);
  const bodySessionId =
    body.sessionId == null
      ? sessionId
      : asNonEmptyString(body.sessionId, 'sessionId', MAX_ID);
  if (bodySessionId !== sessionId) {
    throw new CheckpointValidationError('sessionId mismatch');
  }

  if (body.status !== 'running' && body.status !== 'idle') {
    throw new CheckpointValidationError('status must be running|idle');
  }
  const status = body.status;

  let goal = '';
  if (status === 'running') {
    goal = asNonEmptyString(body.goal, 'goal', MAX_GOAL);
  } else if (body.goal != null) {
    if (typeof body.goal !== 'string') {
      throw new CheckpointValidationError('goal must be string');
    }
    goal = clip(body.goal, MAX_GOAL);
  }

  const messages = sanitizeMessages(body.messages);
  const args = sanitizeArgs(body.args);
  const loop = sanitizeLoop(body.loop);

  let expectedRoute: string | undefined;
  if (body.expectedRoute != null) {
    if (typeof body.expectedRoute !== 'string') {
      throw new CheckpointValidationError('expectedRoute must be string');
    }
    expectedRoute = clip(body.expectedRoute, MAX_ROUTE) || undefined;
  }

  let taskId: string | undefined;
  if (body.taskId != null) {
    if (typeof body.taskId !== 'string') {
      throw new CheckpointValidationError('taskId must be string');
    }
    const trimmed = body.taskId.trim();
    if (trimmed) {
      taskId = clip(trimmed, MAX_ID) || undefined;
    }
  }

  const normalized: LoopCheckpoint = {
    v: 1,
    platformId,
    sessionId,
    goal,
    ...(taskId ? { taskId } : {}),
    messages,
    args,
    loop,
    status,
    expectedRoute,
    updatedAt:
      typeof body.updatedAt === 'number' && Number.isFinite(body.updatedAt)
        ? body.updatedAt
        : Date.now(),
  };

  const bytes = Buffer.byteLength(JSON.stringify(normalized), 'utf8');
  if (bytes > MAX_CHECKPOINT_BYTES) {
    throw new CheckpointValidationError(
      `checkpoint too large (${bytes} > ${MAX_CHECKPOINT_BYTES} bytes)`,
    );
  }

  return normalized;
}

function sanitizeMessages(
  raw: unknown,
): LoopCheckpoint['messages'] {
  if (!Array.isArray(raw)) {
    throw new CheckpointValidationError('messages must be array');
  }
  if (raw.length > MAX_MESSAGES) {
    throw new CheckpointValidationError(
      `messages too many (max ${MAX_MESSAGES})`,
    );
  }
  const out: LoopCheckpoint['messages'] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    if (typeof m.id !== 'string' || typeof m.role !== 'string') continue;
    if (typeof m.text !== 'string') continue;
    out.push({
      id: clip(m.id, MAX_ID),
      role: clip(m.role, 32),
      text: clip(m.text, MAX_MESSAGE_TEXT),
    });
  }
  return out;
}

function sanitizeArgs(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CheckpointValidationError('args must be object');
  }
  let json: string;
  try {
    json = JSON.stringify(raw);
  } catch {
    throw new CheckpointValidationError('args not serializable');
  }
  if (json.length > MAX_ARGS_BYTES) {
    throw new CheckpointValidationError(
      `args too large (max ${MAX_ARGS_BYTES} bytes)`,
    );
  }
  return JSON.parse(json) as Record<string, unknown>;
}

function sanitizeLoop(raw: unknown): AgentLoopState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CheckpointValidationError('loop must be object');
  }
  const o = raw as Record<string, unknown>;
  const turn =
    typeof o.turn === 'number' && Number.isFinite(o.turn)
      ? Math.max(0, Math.min(Math.floor(o.turn), 256))
      : 0;

  const loop: AgentLoopState = { turn };

  if (o.lastAct != null) {
    const act = sanitizeAct(o.lastAct);
    if (act) loop.lastAct = act;
  }
  if (typeof o.lastOk === 'boolean') loop.lastOk = o.lastOk;
  if (typeof o.lastError === 'string') {
    loop.lastError = clip(o.lastError, MAX_ACT_FIELD);
  }
  if (typeof o.lastStatus === 'string' && isActResultStatus(o.lastStatus)) {
    loop.lastStatus = o.lastStatus;
  }
  if (typeof o.enrichCount === 'number' && Number.isFinite(o.enrichCount)) {
    loop.enrichCount = Math.max(0, Math.min(Math.floor(o.enrichCount), 8));
  }
  if (o.history != null) {
    if (!Array.isArray(o.history)) {
      throw new CheckpointValidationError('loop.history must be array');
    }
    if (o.history.length > MAX_LOOP_HISTORY) {
      throw new CheckpointValidationError(
        `loop.history too many (max ${MAX_LOOP_HISTORY})`,
      );
    }
    const history: NonNullable<AgentLoopState['history']> = [];
    for (const row of o.history) {
      if (!row || typeof row !== 'object') continue;
      const h = row as Record<string, unknown>;
      const act = sanitizeAct(h.act);
      if (!act) continue;
      const status = isActResultStatus(h.status) ? h.status : undefined;
      const ok =
        typeof h.ok === 'boolean'
          ? h.ok
          : status
            ? status !== 'failed'
            : false;
      history.push({
        act,
        ok,
        ...(status ? { status } : {}),
      });
    }
    loop.history = history;
  }

  return loop;
}

function sanitizeAct(raw: unknown): AgentAct | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.action !== 'string' || !ALLOWED_ACT.has(o.action)) return null;
  const act: AgentAct = { action: o.action as AgentAct['action'] };
  if (typeof o.uid === 'string') {
    act.uid = clip(o.uid.trim().replace(/^#+/, ''), MAX_ID);
  }
  if (typeof o.text === 'string') act.text = clip(o.text, MAX_ACT_FIELD);
  if (typeof o.route === 'string') act.route = clip(o.route, MAX_ROUTE);
  if (typeof o.hostAction === 'string') {
    act.hostAction = clip(o.hostAction, MAX_ID);
  }
  if (typeof o.description === 'string') {
    act.description = clip(o.description, MAX_ACT_FIELD);
  }
  if (
    o.sensitivity === 'none' ||
    o.sensitivity === 'confirm' ||
    o.sensitivity === 'forbid'
  ) {
    act.sensitivity = o.sensitivity;
  }
  if (o.args != null && typeof o.args === 'object' && !Array.isArray(o.args)) {
    try {
      const json = JSON.stringify(o.args);
      if (json.length <= MAX_ARGS_BYTES) {
        act.args = JSON.parse(json) as Record<string, unknown>;
      }
    } catch {
      /* drop args */
    }
  }
  return act;
}

function asNonEmptyString(
  value: unknown,
  field: string,
  max: number,
): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new CheckpointValidationError(`${field} required`);
  }
  const clipped = clip(value.trim(), max);
  if (!clipped) {
    throw new CheckpointValidationError(`${field} required`);
  }
  return clipped;
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max);
}
