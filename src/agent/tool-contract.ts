export type ToolKind = 'exec' | 'read' | 'write' | 'search' | 'agent' | 'plan' | 'other';

export interface ToolPresentationHints {
  title?: string;
  kind?: string;
  locations?: ReadonlyArray<{ path?: unknown }>;
}

export interface NormalizedToolPresentation {
  kind: ToolKind;
  summary: string;
  detail: string;
}

export interface ToolUseEventPayload {
  type: 'tool_use';
  id: string;
  name: string;
  input: unknown;
  kind: ToolKind;
  summary?: string;
  detail?: string;
}

export const TOOL_SUMMARY_MAX = 80;
export const TOOL_DETAIL_FIELD_MAX = 600;

export function createToolUseEvent(
  id: string,
  name: string,
  input: unknown,
  hints?: ToolPresentationHints,
): ToolUseEventPayload {
  const normalized = normalizeToolCall(name, input, hints);
  return {
    type: 'tool_use',
    id,
    name,
    input,
    kind: normalized.kind,
    ...(normalized.summary ? { summary: normalized.summary } : {}),
    ...(normalized.detail ? { detail: normalized.detail } : {}),
  };
}

export function normalizeToolCall(
  name: string,
  input: unknown,
  hints?: ToolPresentationHints,
): NormalizedToolPresentation {
  const rec = isRecord(input) ? input : undefined;
  const kind = classifyToolKind(name, hints?.kind);
  const summary = extractSummary(name, kind, rec, hints);
  const detail = extractDetail(name, kind, rec, hints, summary);
  return { kind, summary, detail };
}

export function classifyToolKind(name: string, hintKind?: string): ToolKind {
  const lower = name.toLowerCase();
  if (
    lower === 'bash' ||
    lower === 'command_execution' ||
    lower === 'run_command' ||
    lower === 'shell' ||
    lower.includes('command')
  ) {
    return 'exec';
  }
  if (lower === 'read' || lower === 'read_file' || lower === 'view_file') {
    return 'read';
  }
  if (
    lower === 'edit' ||
    lower === 'write' ||
    lower === 'notebookedit' ||
    lower === 'edit_file' ||
    lower === 'write_file' ||
    lower.startsWith('replace_') ||
    lower.startsWith('multi_replace_')
  ) {
    return 'write';
  }
  if (
    lower === 'grep' ||
    lower === 'glob' ||
    lower === 'webfetch' ||
    lower === 'websearch' ||
    lower === 'search_web' ||
    lower === 'grep_search' ||
    lower === 'find_by_name' ||
    lower === 'list_dir'
  ) {
    return 'search';
  }
  if (
    lower === 'agent' ||
    lower === 'task' ||
    lower === 'invoke_subagent' ||
    lower === 'manage_subagents' ||
    lower === 'manage_task' ||
    lower === 'send_message' ||
    lower === 'run_workflow' ||
    lower === 'swarm'
  ) {
    return 'agent';
  }
  if (lower === 'update_steps' || lower === 'todowrite' || lower.startsWith('todo_')) {
    return 'plan';
  }

  const hint = hintKind?.toLowerCase();
  if (hint === 'execute') return 'exec';
  if (hint === 'read') return 'read';
  if (hint === 'edit' || hint === 'write' || hint === 'delete') return 'write';
  if (hint === 'search' || hint === 'fetch') return 'search';
  if (lower.includes('read')) return 'read';
  if (lower.includes('write') || lower.includes('edit')) return 'write';
  if (lower.includes('search') || lower.includes('grep') || lower.includes('glob')) return 'search';
  return 'other';
}

export function toolKindToCotIcon(kind: ToolKind | undefined, name: string): string {
  switch (kind) {
    case 'exec':
      return 'bash';
    case 'read':
      return 'read';
    case 'write':
      return 'write';
    case 'search':
      return 'search';
    case 'agent':
    case 'plan':
      return 'task';
    default:
      break;
  }
  const lower = String(name ?? '').toLowerCase();
  if (lower.includes('search') || lower.includes('grep') || lower.includes('rg')) return 'search';
  if (lower.includes('read')) return 'read';
  if (lower.includes('write') || lower.includes('edit')) return 'write';
  if (lower.includes('doc')) return 'doc';
  if (lower.includes('calendar')) return 'calendar';
  if (lower.includes('task')) return 'task';
  if (lower.includes('command') || lower.includes('bash')) return 'bash';
  return 'default';
}

function extractSummary(
  name: string,
  kind: ToolKind,
  rec: Record<string, unknown> | undefined,
  hints?: ToolPresentationHints,
): string {
  const lower = name.toLowerCase();

  if (kind === 'exec') {
    return (
      pickAny(rec, ['command', 'CommandLine', 'cmd', 'toolSummary']) ||
      cleanTitle(hints?.title, name)
    );
  }

  if (kind === 'read' || kind === 'write') {
    const filePath = pickAny(rec, ['file_path', 'Path', 'path', 'filePath']) || firstLocationPath(hints);
    if (filePath) {
      const range = kind === 'read' ? lineRangeSuffix(rec) : '';
      return truncateOneLine(range ? `${filePath}:${range}` : filePath, TOOL_SUMMARY_MAX);
    }
    return cleanTitle(hints?.title, name);
  }

  if (lower === 'grep' || lower === 'grep_search') {
    const pat = pickAny(rec, ['pattern', 'Query', 'query'], 40);
    const path = pickAny(rec, ['path', 'SearchPath', 'Path'], 30);
    if (pat && path) return `${pat} in ${path}`;
    return pat || path || cleanTitle(hints?.title, name);
  }

  if (lower === 'glob' || lower === 'find_by_name') {
    return pickAny(rec, ['pattern', 'Pattern', 'path', 'SearchDirectory']) || cleanTitle(hints?.title, name);
  }

  if (lower === 'webfetch') {
    return pickAny(rec, ['url', 'Url']) || cleanTitle(hints?.title, name);
  }

  if (lower === 'websearch' || lower === 'search_web') {
    return pickAny(rec, ['query', 'Query'], 60) || cleanTitle(hints?.title, name);
  }

  if (lower === 'agent' || lower === 'task') {
    return pickAny(rec, ['description', 'subagent_type']) || cleanTitle(hints?.title, name);
  }

  if (lower === 'invoke_subagent') {
    return pickAny(rec, ['Role', 'TypeName', 'Prompt']) || cleanTitle(hints?.title, name);
  }

  if (lower === 'manage_subagents' || lower === 'manage_task') {
    const action = pickAny(rec, ['Action', 'action'], 30);
    const target = pickAny(rec, ['TaskId', 'taskId'], 40);
    return action && target ? `${action} ${target}` : action || target || cleanTitle(hints?.title, name);
  }

  if (lower === 'send_message') {
    return pickAny(rec, ['Message', 'message']) || cleanTitle(hints?.title, name);
  }

  if (lower === 'run_workflow') {
    return pickAny(rec, ['Description', 'ScriptPath']) || cleanTitle(hints?.title, name);
  }

  if (lower === 'swarm') {
    const action = pickAny(rec, ['action'], 20);
    const target = pickAny(rec, ['name', 'title'], 50);
    return action && target ? `${action} ${target}` : action || target || cleanTitle(hints?.title, name);
  }

  if (kind === 'plan') {
    const stepsSummary = summarizeSteps(rec?.steps ?? rec?.todos);
    if (stepsSummary) return stepsSummary;
    return cleanTitle(hints?.title, name);
  }

  return (
    pickAny(rec, [
      'command',
      'CommandLine',
      'file_path',
      'Path',
      'path',
      'query',
      'Query',
      'url',
      'Url',
      'description',
      'Description',
      'Action',
      'action',
      'toolSummary',
    ]) ||
    firstLocationPath(hints) ||
    cleanTitle(hints?.title, name)
  );
}

function extractDetail(
  name: string,
  kind: ToolKind,
  rec: Record<string, unknown> | undefined,
  hints: ToolPresentationHints | undefined,
  summary: string,
): string {
  const lower = name.toLowerCase();

  if (kind === 'exec') {
    const cmd = rawAny(rec, ['command', 'CommandLine', 'cmd']);
    return cmd ? `**Command**\n\`\`\`bash\n${truncate(cmd, TOOL_DETAIL_FIELD_MAX)}\n\`\`\`` : '';
  }

  if (kind === 'read' || kind === 'write') {
    const fp = rawAny(rec, ['file_path', 'Path', 'path', 'filePath']) || firstLocationPath(hints);
    return fp ? `**File** \`${fp}\`` : '';
  }

  if (lower === 'grep' || lower === 'grep_search') {
    const lines: string[] = [];
    const pat = rawAny(rec, ['pattern', 'Query', 'query']);
    const path = rawAny(rec, ['path', 'SearchPath', 'Path']);
    if (pat) lines.push(`**Pattern** \`${pat}\``);
    if (path) lines.push(`**Path** \`${path}\``);
    return lines.join('\n');
  }

  if (lower === 'webfetch') {
    const url = rawAny(rec, ['url', 'Url']);
    return url ? `**URL** ${url}` : '';
  }

  if (lower === 'websearch' || lower === 'search_web') {
    const query = rawAny(rec, ['query', 'Query']);
    return query ? `**Query** \`${truncate(query, TOOL_DETAIL_FIELD_MAX)}\`` : '';
  }

  if (lower === 'invoke_subagent') {
    const role = rawAny(rec, ['Role']);
    const typeName = rawAny(rec, ['TypeName']);
    const parts: string[] = [];
    if (role) parts.push(`**Role** ${role}`);
    if (typeName) parts.push(`**Type** \`${typeName}\``);
    return parts.join(' · ');
  }

  if (kind === 'plan' && summary) {
    return `**Steps** ${summary}`;
  }

  return '';
}

function summarizeSteps(rawSteps: unknown): string {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return '';
  const steps = rawSteps.filter(isRecord);
  if (steps.length === 0) return '';
  const total = steps.length;
  const done = steps.filter((s) => s.status === 'done' || s.status === 'completed').length;
  const active = steps.find((s) => s.status === 'in_progress');
  const activeTitle = active
    ? (typeof active.title === 'string' ? active.title : typeof active.content === 'string' ? active.content : '')
    : '';
  if (activeTitle) {
    return truncateOneLine(`${activeTitle} (${done}/${total})`, TOOL_SUMMARY_MAX);
  }
  if (done === total) {
    return `全部完成 (${done}/${total})`;
  }
  const first = steps[0];
  const firstTitle = first
    ? (typeof first.title === 'string' ? first.title : typeof first.content === 'string' ? first.content : '')
    : '';
  return firstTitle ? truncateOneLine(`${firstTitle} (${done}/${total})`, TOOL_SUMMARY_MAX) : `${done}/${total}`;
}

function lineRangeSuffix(rec: Record<string, unknown> | undefined): string {
  if (!rec) return '';
  const start = finiteInt(rec.StartLine ?? rec.start_line ?? rec.offset);
  const end = finiteInt(rec.EndLine ?? rec.end_line);
  if (start !== undefined && end !== undefined) return `${start}-${end}`;
  if (start !== undefined) return `${start}`;
  return '';
}

function finiteInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;
}

function firstLocationPath(hints?: ToolPresentationHints): string {
  if (!Array.isArray(hints?.locations)) return '';
  for (const loc of hints.locations) {
    if (typeof loc?.path === 'string' && loc.path.trim()) return loc.path.trim();
  }
  return '';
}

function cleanTitle(title: string | undefined, name: string): string {
  if (typeof title !== 'string') return '';
  const oneLine = title.replace(/\s+/g, ' ').trim();
  if (!oneLine || oneLine.toLowerCase() === name.toLowerCase()) return '';
  return truncateOneLine(oneLine, TOOL_SUMMARY_MAX);
}

function rawAny(rec: Record<string, unknown> | undefined, keys: readonly string[]): string {
  if (!rec) return '';
  for (const key of keys) {
    const v = rec[key];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return '';
}

function pickAny(
  rec: Record<string, unknown> | undefined,
  keys: readonly string[],
  max = TOOL_SUMMARY_MAX,
): string {
  const raw = rawAny(rec, keys);
  if (!raw) return '';
  return truncateOneLine(raw, max);
}

function truncateOneLine(s: string, max: number): string {
  const oneLine = s.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
