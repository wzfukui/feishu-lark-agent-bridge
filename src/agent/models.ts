import type { AgentKind } from '../config/profile-schema';

/**
 * Sentinel selection for the agent default. Kept as a real option value (rather than empty string)
 * because Feishu's `select_static` requires `initial_option` to match one of
 * the option `value`s exactly and rejects an empty string.
 */
export const DEFAULT_MODEL = 'default';
export const AGY_DEFAULT_MODEL = 'gemini-4-neon-high';

export interface ModelOption {
  /**
   * Stored in `preferences.model` and forwarded to the agent's `--model`
   * flag or native model picker. AGY pins the bridge default to Neon High.
   */
  value: string;
  /** Human-facing label shown in the `/config` picker. */
  label: string;
}

/**
 * Claude Code models. Pinned to concrete version ids (Claude Code's `--model`
 * accepts the full model-id string, not just the `opus`/`sonnet` aliases) so
 * the picker names an exact model. Add new ids here when a generation ships;
 * `opusplan` is kept as the one alias with no versioned equivalent (it runs
 * Opus for planning and Sonnet for execution).
 */
const CLAUDE_MODELS: ModelOption[] = [
  { value: DEFAULT_MODEL, label: '跟随默认（不指定）' },
  { value: 'claude-opus-4-8', label: 'Opus 4.8（最新）' },
  { value: 'claude-opus-4-7', label: 'Opus 4.7' },
  { value: 'claude-sonnet-5', label: 'Sonnet 5（最新）' },
  { value: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
  { value: 'claude-haiku-4-5', label: 'Haiku 4.5（最新）' },
  { value: 'opusplan', label: 'Opus Plan（规划用 Opus，执行用 Sonnet）' },
];

/** Codex CLI models. Forwarded to `codex exec --model`. */
const CODEX_MODELS: ModelOption[] = [
  { value: DEFAULT_MODEL, label: '跟随默认（不指定）' },
  { value: 'gpt-5-codex', label: 'GPT-5 Codex' },
  { value: 'gpt-5', label: 'GPT-5' },
  { value: 'o3', label: 'o3' },
];

/**
 * Kimi Code models. Forwarded to `kimi -m`. Aliases are `<provider>/<model>`
 * pairs defined in the user's kimi config.toml — these are the aliases that
 * ship in kimi's default config. Users with custom providers can set any
 * alias by editing the profile's `preferences.model` in config.json.
 */
const KIMI_MODELS: ModelOption[] = [
  { value: DEFAULT_MODEL, label: '跟随默认（不指定）' },
  { value: 'kimi-code/kimi-for-coding', label: 'Kimi for Coding' },
  { value: 'kimi-code/kimi-for-coding-highspeed', label: 'Kimi for Coding（高速版）' },
  { value: 'kimi-code/k3', label: 'K3' },
  { value: 'kimi-code/k3-256k', label: 'K3（256K 上下文）' },
];

const AGY_MODELS: ModelOption[] = [
  { value: DEFAULT_MODEL, label: '跟随默认（不指定）' },
  { value: AGY_DEFAULT_MODEL, label: 'Gemini 4 Neon High' },
  { value: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon Extra' },
  { value: 'gemini-4-neon-medium', label: 'Gemini 4 Neon Medium' },
  { value: 'gemini-4-neon-low', label: 'Gemini 4 Neon Low' },
  { value: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon High' },
  { value: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon Medium' },
  { value: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen High' },
  { value: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen Medium' },
  { value: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 High' },
  { value: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 High' },
];

/** The model picker options for a profile's agent kind. */
export function supportedModels(agentKind: AgentKind): ModelOption[] {
  switch (agentKind) {
    case 'codex':
      return CODEX_MODELS;
    case 'kimi':
      return KIMI_MODELS;
    case 'agy':
      return AGY_MODELS;
    case 'claude':
      return CLAUDE_MODELS;
  }
}

/** True when the selection means to use the agent default. */
export function isDefaultModel(value: string | undefined): boolean {
  return !value || value === DEFAULT_MODEL;
}

/**
 * Coerce a stored model preference into a value guaranteed to be one of the
 * current agent's picker options — Feishu's `select_static` requires
 * `initial_option` to match an option value exactly. Unknown / cross-agent
 * values (e.g. a Claude alias left over after switching a profile to Codex)
 * fall back to {@link DEFAULT_MODEL}.
 */
export function normalizeModelSelection(
  agentKind: AgentKind,
  value: string | undefined,
): string {
  if (isDefaultModel(value)) return DEFAULT_MODEL;
  return supportedModels(agentKind).some((m) => m.value === value)
    ? (value as string)
    : DEFAULT_MODEL;
}

/**
 * Resolve the concrete model string. Undefined leaves the model to the CLI's
 * own system default. Cross-agent values fall back to the agent default.
 */
export function resolveModelArg(
  agentKind: AgentKind,
  value: string | undefined,
): string | undefined {
  const normalized = normalizeModelSelection(agentKind, value);
  return normalized !== DEFAULT_MODEL ? normalized : undefined;
}

/** Picker label for a stored value, for display in the saved-config card. */
export function modelLabel(agentKind: AgentKind, value: string | undefined): string {
  const normalized = normalizeModelSelection(agentKind, value);
  return supportedModels(agentKind).find((m) => m.value === normalized)?.label ?? normalized;
}
