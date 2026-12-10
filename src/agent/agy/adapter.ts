import { randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { mergeProcessEnv, spawnProcess } from '../../platform/spawn';
import { buildBridgeSystemPrompt } from '../bridge-system-prompt';
import { AGY_FULL_ACCESS_REQUIRED } from '../capability';
import { buildLarkChannelEnv, type LarkChannelEnvContext } from '../lark-channel-env';
import { resolveModelArg } from '../models';
import { checkAgentAvailability, type AgentAvailability, type CheckAgentVersionInput } from '../preflight';
import type { AgentAdapter, AgentBotIdentity, AgentEvent, AgentRun, AgentRunOptions } from '../types';
import { AcpConnection, AcpError, objectValue, type AcpChild, type AcpObject } from './acp';
import { AgyEvents, readTurnUsage } from './events';

const SETUP_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 800;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const AGY_APPROVAL_TIMEOUT_MS = 120_000;

interface PendingPermission {
  rpcId: number | string;
  allow: string;
  reject?: string;
  timer: ReturnType<typeof setTimeout>;
}

export interface AgyAdapterOptions {
  binary?: string;
  larkChannel?: LarkChannelEnvContext;
}

export class AgyAdapter implements AgentAdapter {
  readonly id = 'agy';
  readonly displayName = 'Google Antigravity';

  private readonly binary: string;
  private readonly larkChannel?: LarkChannelEnvContext;
  private botIdentity?: AgentBotIdentity;

  constructor(opts: AgyAdapterOptions = {}) {
    this.binary = opts.binary ?? process.env.LARK_CHANNEL_AGY_BIN ?? 'agy';
    this.larkChannel = opts.larkChannel;
  }

  setBotIdentity(identity: AgentBotIdentity): void {
    this.botIdentity = identity;
  }

  async isAvailable(): Promise<boolean> {
    return (await this.checkAvailability()).ok;
  }

  async checkAvailability(): Promise<AgentAvailability> {
    const executable: CheckAgentVersionInput = {
      agentId: this.id,
      agentName: this.displayName,
      command: this.binary,
      binaryPath: this.binary,
    };
    const version = await checkAgentAvailability(executable);
    if (!version.ok) return version;
    const acp = await checkAgentAvailability({ ...executable, args: ['acp', '--help'] });
    return acp.ok ? version : acp;
  }

  run(opts: AgentRunOptions): AgentRun {
    if (!opts.cwd) throw new Error('cwd is required for AgyAdapter.run');
    if (opts.sandbox !== 'danger-full-access') throw new Error(AGY_FULL_ACCESS_REQUIRED);
    const bypassPermissions = opts.agyApprovalMode !== 'ask';
    const args = bypassPermissions ? ['acp', '--dangerously-skip-permissions'] : ['acp'];
    const child = spawnProcess(this.binary, args, {
      cwd: opts.cwd,
      env: mergeProcessEnv(process.env, buildLarkChannelEnv(this.larkChannel)),
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as AcpChild;
    return new AgyRun(child, {
      ...opts,
      cwd: opts.cwd,
      interactiveToolApproval: !bypassPermissions && opts.interactiveToolApproval,
    }, buildBridgeSystemPrompt(this.botIdentity));
  }
}

class AgyRun implements AgentRun {
  readonly runId: string;
  readonly events: AsyncIterable<AgentEvent>;

  private readonly output = new Readable({ objectMode: true, read() {} });
  private readonly acp: AcpConnection;
  private readonly translator = new AgyEvents();
  private readonly permissions = new Map<string, PendingPermission>();
  private readonly approvalRpcIds = new Set<number | string>();
  private sessionId?: string;
  private livePrompt = false;
  private stopped = false;
  private denied = false;
  private stopping?: Promise<void>;
  private readonly stopGraceMs: number;

  constructor(child: AcpChild, opts: AgentRunOptions & { cwd: string }, systemPrompt: string) {
    this.runId = opts.runId;
    this.events = this.output as AsyncIterable<AgentEvent>;
    this.acp = new AcpConnection(child, (p) => this.update(p), (id, p) => {
      this.handlePermission(id, p, opts.interactiveToolApproval === true);
    });
    this.stopGraceMs = opts.stopGraceMs ?? 5000;
    void this.execute(opts, systemPrompt);
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopped = true;
    this.cancelPermissions();
    if (this.livePrompt && this.sessionId) this.acp.notify('session/cancel', { sessionId: this.sessionId });
    else this.acp.signal('SIGTERM');
    this.stopping = this.reap(this.stopGraceMs);
    return this.stopping;
  }

  waitForExit(timeoutMs: number): Promise<boolean> {
    return waitForExit(this.acp, timeoutMs);
  }

  respondToToolApproval(id: string, allow: boolean): boolean {
    const pending = this.permissions.get(id);
    if (!pending || this.stopped || !this.livePrompt) return false;
    this.permissions.delete(id);
    clearTimeout(pending.timer);
    const chosen = allow ? pending.allow : pending.reject;
    if (!allow) this.denied = true;
    this.acp.respond(pending.rpcId, { outcome: permissionOutcome(chosen) });
    return true;
  }

  private async execute(opts: AgentRunOptions & { cwd: string }, systemPrompt: string): Promise<void> {
    let terminal: AgentEvent;
    try {
      const content = await promptContent(opts.prompt, opts.images);
      this.checkStopped();
      const initialize = objectValue(await this.acp.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'lark-channel-bridge', version: '1' },
      }, SETUP_TIMEOUT_MS));
      if (initialize?.protocolVersion !== 1) throw new Error('当前 AGY 不支持 ACP v1。');
      const capabilities = objectValue(initialize.agentCapabilities);
      const vendor = objectValue(objectValue(capabilities?._meta)?.antigravity);
      if (objectValue(vendor?.systemPrompt)?.append !== true) {
        throw new Error('当前 AGY ACP 缺少追加系统提示词的能力，请升级 agy。');
      }
      if (content.length > 1 && objectValue(capabilities?.promptCapabilities)?.image !== true) {
        throw new Error('当前 AGY ACP 不支持图片附件，请升级 agy。');
      }
      this.checkStopped();
      const response = objectValue(await this.acp.request(opts.sessionId ? 'session/resume' : 'session/new', {
        cwd: opts.cwd,
        mcpServers: [],
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
        _meta: { antigravity: { systemPrompt: { append: systemPrompt } } },
      }, SETUP_TIMEOUT_MS));
      const id = response?.sessionId;
      if (typeof id !== 'string' || !id || (opts.sessionId && id !== opts.sessionId)) {
        throw new Error('AGY 返回了不一致的会话标识。');
      }
      this.sessionId = id;
      let activeModel = readSessionModel(response);
      if (opts.model) {
        const model = parseModel(opts.model);
        await this.configure('model', model.id);
        if (model.effort) await this.configure('thought_level', model.effort);
        activeModel = model.effort ? `${model.id}-${model.effort}` : model.id;
      }
      await this.configure('mode', 'default');
      this.checkStopped();

      this.livePrompt = true;
      const reply = this.acp.request('session/prompt', { sessionId: id, prompt: content });
      this.output.push({
        type: 'system',
        cwd: opts.cwd,
        sessionId: id,
        ...(activeModel ? { model: activeModel } : {}),
      });
      const result = objectValue(await reply);
      this.livePrompt = false;
      if (result) {
        const usage = readTurnUsage(result);
        if (usage) this.output.push(usage);
      }
      switch (result?.stopReason) {
        case 'end_turn':
          terminal = this.denied && !this.translator.hasText
            ? { type: 'error', terminationReason: 'failed', message: 'AGY 工具操作未获批准。' }
            : { type: 'done', sessionId: id, terminationReason: 'normal' };
          break;
        case 'cancelled':
          terminal = { type: 'done', sessionId: id, terminationReason: 'interrupted' };
          break;
        case 'max_tokens':
        case 'max_turn_requests':
          terminal = { type: 'error', terminationReason: 'failed', message: 'AGY 达到了本轮用量上限。' };
          break;
        default:
          terminal = { type: 'error', terminationReason: 'failed', message: 'AGY 未正常完成本轮。' };
      }
    } catch (err) {
      const resumeFailure = err instanceof AcpError && err.method === 'session/resume' &&
        !err.needsAuthentication;
      terminal = {
        type: 'error',
        terminationReason: 'failed',
        message: resumeFailure
          ? '无法恢复 AGY 会话，请使用 /new 开始新会话。'
          : err instanceof Error ? err.message : 'AGY 运行失败。',
      };
    } finally {
      this.livePrompt = false;
      this.cancelPermissions();
      if (this.sessionId && !this.stopped) {
        const sessionId = this.sessionId;
        await this.acp.request('session/close', { sessionId }, CLOSE_TIMEOUT_MS).catch(() => {});
      }
      this.acp.end();
      if (!this.stopping) await this.reap(CLOSE_TIMEOUT_MS);
    }
    if (this.stopped) {
      terminal = { type: 'done', sessionId: this.sessionId, terminationReason: 'interrupted' };
    }
    this.output.push(terminal);
    this.output.push(null);
  }

  private async configure(configId: string, value: string): Promise<void> {
    this.checkStopped();
    const modelOption = configId === 'model' || configId === 'thought_level';
    const rejectedModel = 'AGY 未接受所选模型或推理级别，请用 agy models 检查当前账号可用的模型。';
    const result = objectValue(await this.acp.request('session/set_config_option', {
      sessionId: this.sessionId, configId, value,
    }, SETUP_TIMEOUT_MS).catch((err: unknown) => {
      if (modelOption && err instanceof AcpError && !err.needsAuthentication) {
        throw new Error(rejectedModel);
      }
      throw err;
    }));
    if (!Array.isArray(result?.configOptions) || !result.configOptions.some((entry) => {
      const option = objectValue(entry);
      return option?.id === configId && option.currentValue === value;
    })) {
      throw new Error(modelOption ? rejectedModel : 'AGY 未接受运行模式。');
    }
  }

  private checkStopped(): void {
    if (this.stopped) throw new Error('AGY 运行已中断。');
  }

  private update(params: AcpObject): void {
    if (!this.livePrompt || this.stopped || params.sessionId !== this.sessionId) return;
    const update = objectValue(params.update);
    if (!update) return;
    for (const event of this.translator.update(update)) this.output.push(event);
  }

  private handlePermission(rpcId: number | string, params: AcpObject, interactive: boolean): void {
    if (this.approvalRpcIds.has(rpcId)) return;
    this.approvalRpcIds.add(rpcId);
    if (!this.livePrompt || this.stopped || params.sessionId !== this.sessionId) {
      this.acp.respond(rpcId, { outcome: permissionOutcome() });
      return;
    }
    const options = Array.isArray(params.options) ? params.options : [];
    const reject = optionId(options, 'reject_once');
    const allow = optionId(options, 'allow_once');
    const tool = objectValue(params.toolCall);
    const description = tool && this.translator.approvalDescription(tool);
    if (!interactive || !allow || !description) {
      this.denied = true;
      this.acp.respond(rpcId, { outcome: permissionOutcome(reject) });
      return;
    }
    const id = randomBytes(16).toString('hex');
    const timer = setTimeout(() => this.respondToToolApproval(id, false), AGY_APPROVAL_TIMEOUT_MS);
    this.permissions.set(id, { rpcId, allow, reject, timer });
    this.output.push({ type: 'tool_approval', id, description });
  }

  private cancelPermissions(): void {
    for (const permission of this.permissions.values()) {
      clearTimeout(permission.timer);
      this.acp.respond(permission.rpcId, { outcome: permissionOutcome() });
    }
    this.permissions.clear();
  }

  private async reap(graceMs: number): Promise<void> {
    if (await this.waitForExit(graceMs)) return;
    this.acp.signal('SIGTERM');
    if (await this.waitForExit(CLOSE_TIMEOUT_MS)) return;
    this.acp.signal('SIGKILL');
    await this.waitForExit(CLOSE_TIMEOUT_MS);
  }
}

function parseModel(value: string): { id: string; effort?: string } {
  const trimmed = value.trim();
  if (!trimmed || resolveModelArg('agy', trimmed) !== trimmed) {
    throw new Error('AGY 模型配置不受支持。');
  }
  const match = /^([a-z0-9][a-z0-9._:/-]*)-(low|medium|high|xhigh)$/.exec(trimmed);
  if (match?.[1] && match[2]) {
    return { id: match[1], effort: match[2] };
  }
  return { id: trimmed };
}

function readSessionModel(response: AcpObject | undefined): string | undefined {
  const currentModelId = objectValue(response?.models)?.currentModelId;
  if (typeof currentModelId === 'string' && currentModelId.trim()) {
    return currentModelId.trim();
  }
  const options = Array.isArray(response?.configOptions) ? response.configOptions : [];
  let baseModel: string | undefined;
  let effort: string | undefined;
  for (const entry of options) {
    const option = objectValue(entry);
    if (!option || typeof option.currentValue !== 'string' || !option.currentValue.trim()) continue;
    if (option.id === 'model' || option.category === 'model') {
      baseModel = option.currentValue.trim();
    } else if (option.id === 'thought_level' || option.category === 'thought_level') {
      effort = option.currentValue.trim();
    }
  }
  if (!baseModel) return undefined;
  return effort ? `${baseModel}-${effort}` : baseModel;
}

function optionId(options: unknown[], kind: string): string | undefined {
  for (const value of options) {
    const option = objectValue(value);
    if (option?.kind === kind && typeof option.optionId === 'string') return option.optionId;
  }
  return undefined;
}

function permissionOutcome(optionId?: string): AcpObject {
  return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
}

async function waitForExit(acp: AcpConnection, timeoutMs: number): Promise<boolean> {
  if (acp.closed) return true;
  const timer = new AbortController();
  try {
    return await Promise.race([acp.exited.then(() => true), delay(timeoutMs, false, { signal: timer.signal })]);
  } finally {
    timer.abort();
  }
}

async function promptContent(prompt: string, paths: readonly string[] = []): Promise<AcpObject[]> {
  const content: AcpObject[] = [{ type: 'text', text: prompt }];
  let remaining = MAX_IMAGE_BYTES;
  for (const path of paths) {
    try {
      const file = await open(path, 'r');
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size === 0 || stat.size > remaining) throw new Error();
        const data = Buffer.alloc(stat.size + 1);
        let length = 0;
        while (length < data.length) {
          const { bytesRead } = await file.read(data, length, data.length - length, length);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length !== stat.size) throw new Error();
        const mimeType = imageMime(data.subarray(0, length));
        if (!mimeType) throw new Error();
        content.push({ type: 'image', mimeType, data: data.subarray(0, length).toString('base64') });
        remaining -= length;
      } finally {
        await file.close();
      }
    } catch {
      throw new Error('AGY 无法读取图片附件。请使用 PNG、JPEG、WebP 或 GIF，图片总大小不超过 20 MiB。');
    }
  }
  return content;
}

function imageMime(data: Buffer): string | undefined {
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return 'image/jpeg';
  if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, 6))) return 'image/gif';
  return undefined;
}
