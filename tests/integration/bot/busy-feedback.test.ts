import type { NormalizedMessage } from '@larksuite/channel';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AgentAdapter,
  AgentEvent,
  AgentRun,
  AgentRunOptions,
} from '../../../src/agent/types.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';

const sdkMock = vi.hoisted(() => ({
  channel: undefined as FakeLarkChannel | undefined,
  createLarkChannel: vi.fn(() => {
    if (!sdkMock.channel) throw new Error('fake channel not configured');
    return sdkMock.channel;
  }),
}));

vi.mock('@larksuite/channel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@larksuite/channel')>();
  return {
    ...actual,
    createLarkChannel: sdkMock.createLarkChannel,
  };
});

import { startChannel } from '../../../src/bot/channel.js';

interface MessageHandlerMap {
  message?: (msg: NormalizedMessage) => Promise<void> | void;
}

interface FakeLarkChannel {
  handlers: MessageHandlerMap;
  sent: Array<{ chatId: string; content: unknown; options: unknown }>;
  streams: Array<{ chatId: string; options: unknown }>;
  reactionsAdded: Array<{ messageId: string; emojiType: string; reactionId: string }>;
  reactionsRemoved: Array<{ messageId: string; reactionId: string }>;
  botIdentity: { openId: string; name: string };
  rawClient: {
    request: ReturnType<typeof vi.fn>;
    im: {
      v1: {
        message: { list: ReturnType<typeof vi.fn> };
        messageReaction: {
          create: ReturnType<typeof vi.fn>;
          delete: ReturnType<typeof vi.fn>;
        };
      };
    };
  };
  getAppInfo: ReturnType<typeof vi.fn>;
  listChats: ReturnType<typeof vi.fn>;
  fetchRawMessage: ReturnType<typeof vi.fn>;
  recallMessage: ReturnType<typeof vi.fn>;
  addReaction(messageId: string, emojiType: string): Promise<string>;
  removeReaction(messageId: string, reactionId: string): Promise<void>;
  on(handlers: MessageHandlerMap): void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getChatMode(chatId: string): Promise<'group' | 'topic'>;
  getConnectionStatus(): { state: 'connected'; reconnectAttempts: number };
  send(chatId: string, content: unknown, options?: unknown): Promise<{ messageId: string }>;
  stream(chatId: string, input: unknown, options?: unknown): Promise<{ messageId: string }>;
}

interface ControlledRun {
  opts: AgentRunOptions;
  stopped: boolean;
  push(event: AgentEvent): void;
  finish(): void;
}

class ControlledAgent implements AgentAdapter {
  readonly id = 'codex';
  readonly displayName = 'Codex CLI';
  readonly runs: ControlledRun[] = [];

  async isAvailable(): Promise<boolean> {
    return true;
  }

  run(opts: AgentRunOptions): AgentRun {
    const queue: AgentEvent[] = [];
    let closed = false;
    let notify: (() => void) | undefined;
    let resolveExit: (() => void) | undefined;
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const wake = (): void => {
      const fn = notify;
      notify = undefined;
      fn?.();
    };

    const close = (): void => {
      if (closed) return;
      closed = true;
      wake();
      resolveExit?.();
    };

    const controller: ControlledRun = {
      opts,
      stopped: false,
      push(event: AgentEvent) {
        if (closed) return;
        queue.push(event);
        wake();
      },
      finish() {
        if (closed) return;
        queue.push({ type: 'done', terminationReason: 'normal' });
        close();
      },
    };
    this.runs.push(controller);

    const events: AsyncIterable<AgentEvent> = {
      async *[Symbol.asyncIterator]() {
        while (true) {
          if (queue.length > 0) {
            const evt = queue.shift()!;
            yield evt;
            if (evt.type === 'done' || evt.type === 'error') return;
            continue;
          }
          if (closed) return;
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
        }
      },
    };

    return {
      runId: opts.runId,
      events,
      async stop() {
        controller.stopped = true;
        queue.push({ type: 'done', terminationReason: 'interrupted' });
        close();
      },
      async waitForExit() {
        await exited;
        return true;
      },
    };
  }
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  sdkMock.channel = undefined;
  sdkMock.createLarkChannel.mockClear();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('busy-run feedback, progress shortcuts, and queue-preserving commands', () => {
  it('immediately acknowledges queued messages with live progress, throttles bursts, and flushes queued batch after run A finishes', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({ messageId: 'om_a', content: '执行任务 A' }),
    );
    await waitFor(() => h.agent.runs.length === 1);

    h.agent.runs[0]!.push({ type: 'text', delta: '我先核对配置入口并检查测试范围。' });
    await waitFor(() => h.channel.streams.length === 1);

    // Send B1 while A is running: should receive queued ack + OK reaction.
    await h.channel.handlers.message?.(
      message({ messageId: 'om_b1', content: '同时这个功能也应该支持 API 化' }),
    );
    const acksAfterB1 = sentMarkdowns(h.channel).filter((m) =>
      m.text.includes('已收到你的消息'),
    );
    expect(acksAfterB1).toHaveLength(1);
    expect(acksAfterB1[0]!.text).toContain('我先核对配置入口并检查测试范围。');
    expect(acksAfterB1[0]!.text).toContain('/stop');
    expect(acksAfterB1[0]!.options).toMatchObject({ replyTo: 'om_b1' });
    expect(h.channel.reactionsAdded).toContainEqual(
      expect.objectContaining({ messageId: 'om_b1', emojiType: 'OK' }),
    );

    // Send rapid follow-up B2 within cooldown: no duplicate text wall, still gets OK reaction.
    await h.channel.handlers.message?.(
      message({ messageId: 'om_b2', content: '再补充一点要求' }),
    );
    const acksAfterB2 = sentMarkdowns(h.channel).filter((m) =>
      m.text.includes('已收到你的消息'),
    );
    expect(acksAfterB2).toHaveLength(1);
    expect(h.channel.reactionsAdded).toContainEqual(
      expect.objectContaining({ messageId: 'om_b2', emojiType: 'OK' }),
    );

    // Complete A -> B1 & B2 flush together as run #2, and queued reactions are cleaned up.
    h.agent.runs[0]!.finish();
    await waitFor(() => h.agent.runs.length === 2);

    const secondPrompt = h.agent.runs[1]!.opts.prompt;
    expect(secondPrompt).toContain('同时这个功能也应该支持 API 化');
    expect(secondPrompt).toContain('再补充一点要求');
    expect(h.channel.reactionsRemoved.map((r) => r.messageId)).toEqual(
      expect.arrayContaining(['om_b1', 'om_b2']),
    );

    h.agent.runs[1]!.finish();
  });

  it('replies directly to online/progress queries without enqueuing them, preserving topic threading', async () => {
    const h = await createHarness({ chatMode: 'topic' });
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_a',
        chatType: 'group',
        threadId: 'omt_1',
        rootId: 'om_root',
        replyToMessageId: 'om_root',
        content: '帮我分析一下代码',
      }),
    );
    await waitFor(() => h.agent.runs.length === 1);

    h.agent.runs[0]!.push({
      type: 'tool_use',
      id: 't1',
      name: 'command_execution',
      input: { command: 'git status' },
      summary: '检查 git status',
    });
    await waitFor(() => h.channel.streams.length === 1);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_q',
        chatType: 'group',
        threadId: 'omt_1',
        rootId: 'om_root',
        replyToMessageId: 'om_root',
        content: '@Bridge 进度怎么样？',
      }),
    );

    const statusReplies = sentMarkdowns(h.channel).filter((m) =>
      m.text.includes('本条查询直接回复，未入队'),
    );
    expect(statusReplies).toHaveLength(1);
    expect(statusReplies[0]!.text).toContain('检查 git status');
    expect(statusReplies[0]!.options).toMatchObject({
      replyTo: 'om_q',
      replyInThread: true,
    });

    // Finish A and wait past the 600ms debounce window: no second run should start.
    h.agent.runs[0]!.finish();
    await delay(800);
    expect(h.agent.runs).toHaveLength(1);
  });

  it('queues quoted progress-like questions instead of hijacking them as bot status queries', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({ messageId: 'om_a', content: '执行任务 A' }),
    );
    await waitFor(() => h.agent.runs.length === 1);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_quote_q',
        replyToMessageId: 'om_other_msg',
        content: '进度怎么样？',
      }),
    );

    expect(
      sentMarkdowns(h.channel).some((m) => m.text.includes('本条查询直接回复，未入队')),
    ).toBe(false);
    expect(
      sentMarkdowns(h.channel).some((m) => m.text.includes('已收到你的消息')),
    ).toBe(true);

    h.agent.runs[0]!.finish();
    await waitFor(() => h.agent.runs.length === 2);
    expect(h.agent.runs[1]!.opts.prompt).toContain('进度怎么样？');
    h.agent.runs[1]!.finish();
  });

  it('preserves queued messages when read-only commands (/progress, /status) run during active task', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({ messageId: 'om_a', content: '执行长任务 A' }),
    );
    await waitFor(() => h.agent.runs.length === 1);

    // Queue message B while A is active.
    await h.channel.handlers.message?.(
      message({ messageId: 'om_b', content: '排队的业务指令 B' }),
    );

    // Run read-only commands while A is active.
    await h.channel.handlers.message?.(
      message({ messageId: 'om_prog', content: '/progress' }),
    );
    await h.channel.handlers.message?.(
      message({ messageId: 'om_stat', content: '/status' }),
    );

    const progressMsg = sentMarkdowns(h.channel).find((m) =>
      m.text.includes('当前任务仍在执行中'),
    );
    expect(progressMsg?.text).toContain('当前排队消息：1 条');

    const statusCardMsg = h.channel.sent.find(
      (s) => typeof s.content === 'object' && s.content !== null && 'card' in s.content,
    );
    expect(JSON.stringify(statusCardMsg?.content)).toContain('1 条消息等待执行');

    // Finish A -> B must still execute!
    h.agent.runs[0]!.finish();
    await waitFor(() => h.agent.runs.length === 2);
    expect(h.agent.runs[1]!.opts.prompt).toContain('排队的业务指令 B');
    h.agent.runs[1]!.finish();
  });

  it('cancels queued messages and reports the count when /stop runs during an active task', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(
      message({ messageId: 'om_a', content: '执行长任务 A' }),
    );
    await waitFor(() => h.agent.runs.length === 1);

    await h.channel.handlers.message?.(
      message({ messageId: 'om_b', content: '不该被执行的排队消息 B' }),
    );

    await h.channel.handlers.message?.(
      message({ messageId: 'om_stop', content: '/stop' }),
    );

    expect(h.agent.runs[0]!.stopped).toBe(true);
    const stopReply = sentMarkdowns(h.channel).find((m) =>
      m.text.includes('并取消了 1 条排队消息'),
    );
    expect(stopReply).toBeDefined();

    await delay(800);
    expect(h.agent.runs).toHaveLength(1);
  });

  it('isolates busy state, queued acks, and /stop across topic scopes and separate chats', async () => {
    const h = await createHarness({ chatMode: 'topic' });
    h.profileConfig.preferences.maxConcurrentRuns = 3;
    await startTestBridge(h);

    // Start run in topic 1 and queue a follow-up in topic 1.
    await h.channel.handlers.message?.(
      message({
        messageId: 'om_t1_a',
        chatId: 'c_chat',
        chatType: 'group',
        threadId: 'omt_1',
        rootId: 'om_t1_root',
        replyToMessageId: 'om_t1_root',
        content: '话题1的任务A',
      }),
    );
    await waitFor(() => h.agent.runs.length === 1);

    await h.channel.handlers.message?.(
      message({
        messageId: 'om_t1_b',
        chatId: 'c_chat',
        chatType: 'group',
        threadId: 'omt_1',
        rootId: 'om_t1_root',
        replyToMessageId: 'om_t1_root',
        content: '话题1的排队消息B',
      }),
    );

    // Send a message in topic 2: must NOT receive a queued ack and must start concurrently.
    await h.channel.handlers.message?.(
      message({
        messageId: 'om_t2_a',
        chatId: 'c_chat',
        chatType: 'group',
        threadId: 'omt_2',
        rootId: 'om_t2_root',
        replyToMessageId: 'om_t2_root',
        content: '话题2的独立任务',
      }),
    );
    await waitFor(() => h.agent.runs.length === 2);

    const t2Acks = sentMarkdowns(h.channel).filter(
      (m) =>
        m.text.includes('已收到你的消息') &&
        (m.options as { replyTo?: string } | undefined)?.replyTo === 'om_t2_a',
    );
    expect(t2Acks).toHaveLength(0);

    // /stop in topic 1 stops topic 1 & cancels topic 1's queue, without affecting topic 2.
    await h.channel.handlers.message?.(
      message({
        messageId: 'om_t1_stop',
        chatId: 'c_chat',
        chatType: 'group',
        threadId: 'omt_1',
        rootId: 'om_t1_root',
        replyToMessageId: 'om_t1_root',
        content: '/stop',
      }),
    );
    expect(h.agent.runs[0]!.stopped).toBe(true);
    expect(h.agent.runs[1]!.stopped).toBe(false);

    h.agent.runs[1]!.finish();
    await delay(800);
    expect(h.agent.runs).toHaveLength(2);
  });
});

async function createHarness(options: { chatMode?: 'group' | 'topic' } = {}): Promise<{
  tmp: TmpProfile;
  channel: FakeLarkChannel;
  agent: ControlledAgent;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
}> {
  const tmp = await createTmpProfile('busy-feedback-test-');
  const handlers: MessageHandlerMap = {};
  const sent: FakeLarkChannel['sent'] = [];
  const streams: FakeLarkChannel['streams'] = [];
  const reactionsAdded: FakeLarkChannel['reactionsAdded'] = [];
  const reactionsRemoved: FakeLarkChannel['reactionsRemoved'] = [];
  let nextMsg = 1;
  let nextReaction = 1;

  const channel: FakeLarkChannel = {
    handlers,
    sent,
    streams,
    reactionsAdded,
    reactionsRemoved,
    botIdentity: { openId: 'ou_bot', name: 'Bridge' },
    rawClient: {
      request: vi.fn(async () => ({})),
      im: {
        v1: {
          message: { list: vi.fn(async () => ({ data: { items: [] } })) },
          messageReaction: {
            create: vi.fn(async () => ({ data: { reaction_id: 'rx_raw' } })),
            delete: vi.fn(async () => ({})),
          },
        },
      },
    },
    getAppInfo: vi.fn(async () => ({ creatorId: 'ou_user' })),
    listChats: vi.fn(async () => []),
    fetchRawMessage: vi.fn(async () => [{}]),
    recallMessage: vi.fn(async () => {}),
    async addReaction(messageId: string, emojiType: string): Promise<string> {
      const reactionId = `rx_${nextReaction++}`;
      reactionsAdded.push({ messageId, emojiType, reactionId });
      return reactionId;
    },
    async removeReaction(messageId: string, reactionId: string): Promise<void> {
      reactionsRemoved.push({ messageId, reactionId });
    },
    on(next) {
      Object.assign(handlers, next);
    },
    async connect() {},
    async disconnect() {},
    async getChatMode() {
      return options.chatMode ?? 'group';
    },
    getConnectionStatus() {
      return { state: 'connected', reconnectAttempts: 0 };
    },
    async send(chatId, content, opts) {
      sent.push({ chatId, content, options: opts });
      return { messageId: `om_out_${nextMsg++}` };
    },
    async stream(chatId, input, opts) {
      streams.push({ chatId, options: opts });
      const card = (input as { card?: { producer: (ctrl: { update: (c: unknown) => Promise<void> }) => Promise<void> } }).card;
      if (card) {
        await card.producer({ update: async () => {} });
      }
      const md = (input as { markdown?: (ctrl: { setContent: (s: string) => Promise<void> }) => Promise<void> }).markdown;
      if (md) {
        await md({ setContent: async () => {} });
      }
      return { messageId: `om_stream_${nextMsg++}` };
    },
  };
  sdkMock.channel = channel;

  const agent = new ControlledAgent();
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const profileConfig = createDefaultProfileConfig({
    agentKind: 'codex',
    codex: { binaryPath: 'codex' },
    accounts: { app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' } },
    access: {
      admins: ['ou_user'],
      allowedUsers: ['ou_user'],
      allowedChats: ['c_chat'],
      requireMentionInGroup: false,
    },
  });
  profileConfig.workspaces.default = tmp.workspace;

  return { tmp, channel, agent, sessions, workspaces, profileConfig };
}

async function startTestBridge(
  h: Awaited<ReturnType<typeof createHarness>>,
): Promise<void> {
  const bridge = await startChannel({
    cfg: h.profileConfig,
    agent: h.agent,
    sessions: h.sessions,
    workspaces: h.workspaces,
    controls: {
      profile: 'codex',
      profileConfig: h.profileConfig,
      botOwnerId: 'ou_user',
      ownerRefreshState: 'ok',
      async refreshOwner() {},
      async restart() {},
      async exit() {},
      configPath: join(h.tmp.profile, 'config.json'),
      cfg: h.profileConfig,
      processId: 'proc-1',
    },
  });
  cleanups.push(async () => {
    await bridge.disconnect();
    await h.tmp.cleanup();
  });
}

function message(
  overrides: Partial<NormalizedMessage> & { messageId: string; content: string },
): NormalizedMessage {
  return {
    messageId: overrides.messageId,
    chatId: overrides.chatId ?? 'c_chat',
    chatType: overrides.chatType ?? 'p2p',
    senderId: overrides.senderId ?? 'ou_user',
    senderName: overrides.senderName ?? 'User',
    senderType: overrides.senderType ?? 'user',
    content: overrides.content,
    resources: overrides.resources ?? [],
    mentionedBot: overrides.mentionedBot ?? true,
    threadId: overrides.threadId,
    rootId: overrides.rootId,
    replyToMessageId: overrides.replyToMessageId,
  } as NormalizedMessage;
}

function sentMarkdowns(
  channel: FakeLarkChannel,
): Array<{ text: string; options: unknown }> {
  return channel.sent
    .filter(
      (s) =>
        typeof s.content === 'object' &&
        s.content !== null &&
        typeof (s.content as { markdown?: unknown }).markdown === 'string',
    )
    .map((s) => ({
      text: (s.content as { markdown: string }).markdown,
      options: s.options,
    }));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(20);
  }
  throw new Error('timed out waiting for condition');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
