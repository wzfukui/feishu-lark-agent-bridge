import type { LarkChannel } from '@larksuite/channel';
import type { AgentEvent } from '../agent/types';
import type { RunState } from '../card/run-state';
import { redactDiagnosticText } from '../core/logger';
import type { RunHandle, RunPhase, RunProgress } from './active-runs';
import { removeReaction } from './reaction';

const MAX_PUBLIC_PROGRESS_CHARS = 240;
const MAX_TOOL_LABEL_CHARS = 60;
const MAX_STATUS_QUERY_CHARS = 24;
export const DEFAULT_QUEUED_ACK_COOLDOWN_MS = 15_000;

const PUBLIC_SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b(Authorization\s*[:=]\s*Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, '$1[REDACTED]'],
  [/\b(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/g, '$1[REDACTED]'],
  [
    /\b(access_token|tenant_access_token|app_access_token|app_secret|appSecret|api_key|apiKey|password|passwd|secret|token|authorization)(\s*[:=]\s*)([^&\s"',}\]]+)/gi,
    '$1$2[REDACTED]',
  ],
  [
    /("(?:app_secret|appSecret|access_token|tenant_access_token|app_access_token|api_key|apiKey|password|secret|token|authorization)"\s*:\s*")[^"]+(")/gi,
    '$1[REDACTED]$2',
  ],
  [/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|glpat|xoxb|xoxp|xapp)-[A-Za-z0-9._-]{10,}\b/g, '[REDACTED]'],
];

const BUSY_STATUS_EXACT_QUERIES = new Set([
  // Presence / online checks
  '在吗',
  '在么',
  '在嘛',
  '在不在',
  '还在吗',
  '还在么',
  '还在嘛',
  '还在吗吗',
  '活着吗',
  '在线吗',
  '在线么',
  '在线',
  '你好在吗',
  'ping',
  'online',
  'are you there',
  'still there',
  // Progress checks
  '进度',
  '进度如何',
  '进度怎么样',
  '进度怎样',
  '进度咋样',
  '什么进度',
  '啥进度',
  '现在什么进度',
  '目前进度',
  '目前什么进度',
  '当前进度',
  '进展',
  '进展如何',
  '进展怎么样',
  '进展怎样',
  '进展咋样',
  '什么进展',
  '目前进展',
  '当前进展',
  '做到哪了',
  '做到哪一步了',
  '做到哪里了',
  '跑到哪了',
  '跑到哪一步了',
  '进行到哪了',
  '卡住了吗',
  '卡住了么',
  '卡住了没',
  '卡死了吗',
  '卡死了么',
  '是不是卡住了',
  '还在跑吗',
  '还在跑么',
  '还在执行吗',
  '还在执行么',
  '还在运行吗',
  '还在干活吗',
  '跑完了吗',
  '跑完了么',
  '跑完没',
  '好了吗',
  '好了么',
  '好了没',
  '完成没',
  '完成了吗',
  '完成了么',
  '怎么样了',
  '咋样了',
  'status',
  'progress',
]);

/**
 * Sync live telemetry onto `handle.progress` as agent events stream in.
 * Keeps `lastPublicProgress` strictly to user-facing text (never internal
 * reasoning) so queued acks and `/progress` only expose public updates.
 */
export function syncRunProgress(
  handle: RunHandle,
  state: RunState,
  evt: AgentEvent,
  now = Date.now(),
): void {
  const progress = handle.progress;
  progress.lastEventAt = now;
  progress.phase = resolvePhase(state, evt, progress.phase);
  progress.activeTools = collectActiveTools(state);

  const publicText = extractLatestPublicProgress(state);
  if (publicText && publicText !== progress.lastPublicProgress) {
    progress.lastPublicProgress = publicText;
    progress.lastPublicProgressAt = now;
  }
}

/**
 * Conservative matcher for online / progress queries while a run is active.
 * Never swallows multi-line messages, slash commands, or longer instructions.
 */
export function isBusyStatusQuery(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed || trimmed.startsWith('/') || trimmed.includes('\n')) return false;

  // Strip at most one leading Feishu @mention token (e.g. "@Codex-bot 进度怎么样？").
  // If another @mention remains (multi-party group message), do not intercept.
  let normalized = trimmed.replace(/^@\S+\s*/, '').trim();
  if (!normalized || normalized.includes('@') || normalized.length > MAX_STATUS_QUERY_CHARS) {
    return false;
  }

  // Strip leading/trailing question/exclamation/filler punctuation.
  normalized = normalized
    .replace(/[？?！!。.~～,，…\s]+$/g, '')
    .replace(/^[？?！!。.~～,，…\s]+/g, '')
    .toLowerCase();

  if (!normalized) return false;
  return BUSY_STATUS_EXACT_QUERIES.has(normalized);
}

export function formatElapsed(startedAt: number, now = Date.now()): string {
  const elapsedMs = Math.max(0, now - startedAt);
  const totalSeconds = Math.floor(elapsedMs / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds} 秒`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours} 小时 ${remMinutes} 分钟` : `${hours} 小时`;
}

export function formatLocalTimeWithAge(ts: number, now = Date.now()): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ageSec = Math.max(0, Math.floor((now - ts) / 1000));
  const age =
    ageSec < 60
      ? `${ageSec} 秒前`
      : ageSec < 3600
        ? `${Math.floor(ageSec / 60)} 分钟前`
        : `${Math.floor(ageSec / 3600)} 小时前`;
  return `${hh}:${mm}:${ss}（${age}）`;
}

export interface QueuedAckInput {
  progress?: RunProgress;
  queueSize: number;
  now?: number;
  showToolCalls?: boolean;
}

export function formatQueuedAck(input: QueuedAckInput): string {
  const now = input.now ?? Date.now();
  const queueHint =
    input.queueSize > 1 ? `（当前排队 ${input.queueSize} 条）` : '';
  const lines = [
    `已收到你的消息。当前任务仍在执行，这条新消息已排队等待交给 agent${queueHint}。`,
    ...formatProgressLines(input.progress, now, input.showToolCalls ?? true),
    '发送「进度」或 `/progress` 可直接查询当前进展（不会入队）；其他消息将在当前任务结束后交给 agent。需要立即停止时可用 `/stop`（会取消排队消息）。',
  ];
  return lines.join('\n');
}

export interface BusyStatusReplyInput {
  progress?: RunProgress;
  queuedCount: number;
  now?: number;
  fromCommand?: boolean;
  showToolCalls?: boolean;
}

export function formatBusyStatusReply(input: BusyStatusReplyInput): string {
  const now = input.now ?? Date.now();
  const header = input.fromCommand
    ? '当前任务仍在执行中：'
    : '机器人在线，当前任务仍在执行（本条查询直接回复，未入队）。';
  const queueLine =
    input.queuedCount > 0
      ? `当前排队消息：${input.queuedCount} 条。需要立即停止时可用 \`/stop\`（会取消排队消息）。`
      : '当前无排队消息。需要立即停止时可用 `/stop`。';
  const lines = [
    header,
    ...formatProgressLines(input.progress, now, input.showToolCalls ?? true),
    queueLine,
  ];
  return lines.join('\n');
}

export function formatRunSummaryLine(
  progress: RunProgress,
  now = Date.now(),
  showToolCalls = true,
): string {
  const parts = [`已运行 ${formatElapsed(progress.startedAt, now)}`];
  if (progress.lastEventAt !== undefined) {
    parts.push(`最近事件 ${formatLocalTimeWithAge(progress.lastEventAt, now)}`);
  }
  if (showToolCalls && progress.activeTools.length > 0) {
    parts.push(`工具：${progress.activeTools.slice(-2).join('、')}`);
  } else {
    parts.push(phaseLabel(progress.phase));
  }
  return parts.join(' · ');
}

function formatProgressLines(
  progress: RunProgress | undefined,
  now: number,
  showToolCalls: boolean,
): string[] {
  if (!progress) {
    return ['当前任务正在启动或等待执行槽位。'];
  }
  const lines: string[] = [];
  const elapsed = formatElapsed(progress.startedAt, now);
  if (progress.lastEventAt !== undefined) {
    lines.push(
      `当前任务已运行 ${elapsed}；最近 agent 事件 ${formatLocalTimeWithAge(progress.lastEventAt, now)}。`,
    );
  } else {
    lines.push(`当前任务已运行 ${elapsed}（等待 agent 首个事件）。`);
  }

  if (progress.lastPublicProgress && progress.lastPublicProgressAt !== undefined) {
    lines.push(
      `最近公开进展 ${formatLocalTimeWithAge(progress.lastPublicProgressAt, now)}：${progress.lastPublicProgress}`,
    );
  } else if (showToolCalls && progress.activeTools.length > 0) {
    lines.push(`当前正在执行工具：${progress.activeTools.slice(-2).join('、')}。`);
  } else {
    lines.push(`当前阶段：${phaseLabel(progress.phase)}。`);
  }
  return lines;
}

function phaseLabel(phase: RunPhase): string {
  switch (phase) {
    case 'thinking':
      return '正在思考中';
    case 'tool_running':
      return '正在执行工具';
    case 'streaming':
      return '正在生成回复';
    default:
      return '正在启动任务';
  }
}

function resolvePhase(state: RunState, evt: AgentEvent, current: RunPhase): RunPhase {
  if (evt.type === 'system' || evt.type === 'usage') return current;
  if (state.footer === 'tool_running' || evt.type === 'tool_use') return 'tool_running';
  if (state.footer === 'streaming' || evt.type === 'text' || evt.type === 'final_text') {
    return 'streaming';
  }
  if (state.footer === 'thinking' || evt.type === 'thinking') return 'thinking';
  return current;
}

function collectActiveTools(state: RunState): string[] {
  const labels: string[] = [];
  for (const block of state.blocks) {
    if (block.kind !== 'tool' || block.tool.status !== 'running') continue;
    const raw = (block.tool.summary || block.tool.name || '').replace(/\s+/g, ' ').trim();
    if (!raw) continue;
    const sanitized = sanitizePublicSecrets(redactDiagnosticText(raw));
    labels.push(truncate(sanitized, MAX_TOOL_LABEL_CHARS));
  }
  return labels;
}

function extractLatestPublicProgress(state: RunState): string | undefined {
  if (state.finalText?.trim()) {
    return normalizePublicProgress(state.finalText);
  }
  for (let i = state.blocks.length - 1; i >= 0; i--) {
    const block = state.blocks[i];
    if (block?.kind === 'text' && block.content.trim()) {
      return normalizePublicProgress(block.content);
    }
  }
  return undefined;
}

export function sanitizePublicSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PUBLIC_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function normalizePublicProgress(text: string): string {
  const collapsed = sanitizePublicSecrets(text).replace(/\s+/g, ' ').trim();
  return truncate(collapsed, MAX_PUBLIC_PROGRESS_CHARS);
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1)}…`;
}

interface TrackedReaction {
  messageId: string;
  reactionPromise: Promise<string | undefined>;
}

/**
 * Tracks per-scope queued-ack throttling and queued emoji reactions so rapid
 * bursts of messages during an active run don't flood the chat while still
 * acknowledging each queued message and cleaning up reactions once flushed or
 * cancelled.
 */
export class BusyFeedbackTracker {
  private readonly lastAckAt = new Map<string, number>();
  private readonly queuedReactions = new Map<string, TrackedReaction[]>();
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(opts: { cooldownMs?: number; now?: () => number } = {}) {
    this.cooldownMs = opts.cooldownMs ?? DEFAULT_QUEUED_ACK_COOLDOWN_MS;
    this.now = opts.now ?? Date.now;
  }

  shouldSendQueuedAck(scope: string): boolean {
    const last = this.lastAckAt.get(scope);
    if (last === undefined) return true;
    return this.now() - last >= this.cooldownMs;
  }

  markQueuedAckSent(scope: string): void {
    this.lastAckAt.set(scope, this.now());
  }

  trackQueuedReaction(
    scope: string,
    messageId: string,
    reactionPromise: Promise<string | undefined>,
  ): void {
    const list = this.queuedReactions.get(scope);
    const entry = { messageId, reactionPromise };
    if (list) list.push(entry);
    else this.queuedReactions.set(scope, [entry]);
  }

  resetAckCooldown(scope: string): void {
    this.lastAckAt.delete(scope);
  }

  clearQueuedReactions(scope: string, channel: LarkChannel): void {
    const list = this.queuedReactions.get(scope);
    this.queuedReactions.delete(scope);
    if (!list || list.length === 0) return;
    for (const item of list) {
      void item.reactionPromise
        .then((reactionId) => {
          if (reactionId) return removeReaction(channel, item.messageId, reactionId);
          return undefined;
        })
        .catch(() => {});
    }
  }

  clearScope(scope: string, channel: LarkChannel): void {
    this.resetAckCooldown(scope);
    this.clearQueuedReactions(scope, channel);
  }

  clearAll(channel: LarkChannel): void {
    const scopes = new Set([...this.lastAckAt.keys(), ...this.queuedReactions.keys()]);
    for (const scope of scopes) {
      this.clearScope(scope, channel);
    }
  }
}
