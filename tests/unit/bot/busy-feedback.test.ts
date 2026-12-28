import type { LarkChannel } from '@larksuite/channel';
import { describe, expect, it, vi } from 'vitest';
import { ActiveRuns } from '../../../src/bot/active-runs.js';
import {
  BusyFeedbackTracker,
  formatBusyStatusReply,
  formatElapsed,
  formatQueuedAck,
  isBusyStatusQuery,
  syncRunProgress,
} from '../../../src/bot/busy-feedback.js';
import { initialState, reduce } from '../../../src/card/run-state.js';
import { createFakeAgent } from '../../helpers/fake-agent.js';

describe('isBusyStatusQuery', () => {
  it('matches unambiguous presence and progress queries (with optional leading mention and punctuation)', () => {
    for (const text of [
      '在吗',
      '在吗？',
      '还在吗?',
      '进度',
      '进度怎么样？',
      '目前什么进度',
      '做到哪了？',
      '卡住了吗',
      '@Codex-bot 进度如何？',
      '@Bridge 在不在',
      'ping',
      'Progress?',
      'status',
    ]) {
      expect(isBusyStatusQuery(text), text).toBe(true);
    }
  });

  it('rejects real instructions, slash commands, multi-line text, and bare mentions', () => {
    for (const text of [
      '',
      '   ',
      '@Codex-bot',
      '/progress',
      '/status',
      '同时这个功能也应该支持API/CLI化',
      '请把进度表发我一下',
      '帮我看下项目进度文档',
      '进度\n顺便改一下代码',
      '在吗，顺便帮我查一下今天的日志',
      '@Codex-bot @Alice 进度怎么样？',
      '@Alice @Codex-bot 在吗',
    ]) {
      expect(isBusyStatusQuery(text), text).toBe(false);
    }
  });
});

describe('syncRunProgress', () => {
  it('tracks event timestamps, active tools, and public text without leaking thinking', () => {
    const activeRuns = new ActiveRuns();
    const agent = createFakeAgent();
    const run = agent.run({ runId: 'run-1', prompt: 'hi' });
    const handle = activeRuns.register('chat-1', run, 1000);
    let state = initialState;

    syncRunProgress(handle, state, { type: 'system', sessionId: 's-1' }, 1500);
    expect(handle.progress.phase).toBe('starting');
    expect(handle.progress.lastEventAt).toBe(1500);
    expect(handle.progress.lastPublicProgress).toBeUndefined();

    const thinkingEvt = { type: 'thinking' as const, delta: 'internal chain of thought' };
    state = reduce(state, thinkingEvt);
    syncRunProgress(handle, state, thinkingEvt, 2000);
    expect(handle.progress.phase).toBe('thinking');
    expect(handle.progress.lastPublicProgress).toBeUndefined();

    const toolStart = {
      type: 'tool_use' as const,
      id: 't1',
      name: 'command_execution',
      input: { command: 'pnpm test' },
      summary: '运行测试 pnpm test',
    };
    state = reduce(state, toolStart);
    syncRunProgress(handle, state, toolStart, 3000);
    expect(handle.progress.phase).toBe('tool_running');
    expect(handle.progress.activeTools).toEqual(['运行测试 pnpm test']);

    const toolDone = {
      type: 'tool_result' as const,
      id: 't1',
      output: 'ok',
      isError: false,
    };
    state = reduce(state, toolDone);
    syncRunProgress(handle, state, toolDone, 4000);
    expect(handle.progress.activeTools).toEqual([]);

    const text1 = { type: 'text' as const, delta: '我先核对现有配置入口，' };
    state = reduce(state, text1);
    syncRunProgress(handle, state, text1, 5000);
    const text2 = { type: 'text' as const, delta: '确认后再继续。' };
    state = reduce(state, text2);
    syncRunProgress(handle, state, text2, 5500);

    expect(handle.progress.phase).toBe('streaming');
    expect(handle.progress.lastPublicProgress).toBe('我先核对现有配置入口，确认后再继续。');
    expect(handle.progress.lastPublicProgressAt).toBe(5500);
    expect(handle.progress.lastEventAt).toBe(5500);
  });

  it('redacts secrets and credentials from public progress text and active tool summaries', () => {
    const activeRuns = new ActiveRuns();
    const agent = createFakeAgent();
    const run = agent.run({ runId: 'run-sec', prompt: 'hi' });
    const handle = activeRuns.register('chat-1', run, 1000);
    let state = initialState;

    const toolStart = {
      type: 'tool_use' as const,
      id: 't-sec',
      name: 'command_execution',
      input: { command: 'curl -H "Authorization: Bearer secret-abc123456" /Users/alice/.env' },
      summary: 'curl -H "Authorization: Bearer secret-abc123456" /Users/alice/.env',
    };
    state = reduce(state, toolStart);
    syncRunProgress(handle, state, toolStart, 2000);
    expect(handle.progress.activeTools[0]).not.toContain('secret-abc123456');
    expect(handle.progress.activeTools[0]).not.toContain('/Users/alice/.env');
    expect(handle.progress.activeTools[0]).toContain('[REDACTED]');

    const textEvt = {
      type: 'text' as const,
      delta: '已检查 token=myTopSecretValue123 和 sk-live1234567890abcdef 的配置。',
    };
    state = reduce(state, textEvt);
    syncRunProgress(handle, state, textEvt, 3000);
    expect(handle.progress.lastPublicProgress).not.toContain('myTopSecretValue123');
    expect(handle.progress.lastPublicProgress).not.toContain('sk-live1234567890abcdef');
    expect(handle.progress.lastPublicProgress).toContain('[REDACTED]');
  });
});

describe('formatters', () => {
  it('hides tool labels when showToolCalls is false', () => {
    const now = Date.UTC(2026, 11, 28, 14, 56, 0);
    const progress = {
      startedAt: now - 30_000,
      lastEventAt: now - 2_000,
      activeTools: ['running sensitive_tool_name'],
      phase: 'tool_running' as const,
    };

    const ackHidden = formatQueuedAck({ progress, queueSize: 1, now, showToolCalls: false });
    expect(ackHidden).not.toContain('sensitive_tool_name');
    expect(ackHidden).toContain('当前阶段：正在执行工具。');

    const statusHidden = formatBusyStatusReply({
      progress,
      queuedCount: 0,
      now,
      showToolCalls: false,
    });
    expect(statusHidden).not.toContain('sensitive_tool_name');
    expect(statusHidden).toContain('当前阶段：正在执行工具。');
  });
  it('formats elapsed durations cleanly across seconds and minutes', () => {
    expect(formatElapsed(1000, 1000)).toBe('0 秒');
    expect(formatElapsed(1000, 46_000)).toBe('45 秒');
    expect(formatElapsed(1000, 121_000)).toBe('2 分钟');
    expect(formatElapsed(1000, 136_000)).toBe('2 分 15 秒');
  });

  it('formats queued ack and direct status reply with public progress and /stop hint', () => {
    const now = Date.UTC(2026, 11, 28, 14, 56, 0);
    const progress = {
      startedAt: now - 90_000,
      lastEventAt: now - 5_000,
      lastPublicProgress: '正在核对配置入口并检查测试范围。',
      lastPublicProgressAt: now - 20_000,
      activeTools: [],
      phase: 'streaming' as const,
    };

    const ack = formatQueuedAck({ progress, queueSize: 2, now });
    expect(ack).toContain('已收到你的消息');
    expect(ack).toContain('当前排队 2 条');
    expect(ack).toContain('1 分 30 秒');
    expect(ack).toContain('最近 agent 事件');
    expect(ack).toContain('最近公开进展');
    expect(ack).toContain('正在核对配置入口并检查测试范围。');
    expect(ack).toContain('/stop');

    const status = formatBusyStatusReply({ progress, queuedCount: 1, now });
    expect(status).toContain('未入队');
    expect(status).toContain('当前排队消息：1 条');
    expect(status).toContain('正在核对配置入口并检查测试范围。');
  });
});

describe('BusyFeedbackTracker', () => {
  it('throttles queued ack replies within cooldown and cleans up tracked reactions', async () => {
    let clock = 10_000;
    const tracker = new BusyFeedbackTracker({ cooldownMs: 15_000, now: () => clock });
    const removeReaction = vi.fn(async () => {});
    const fakeChannel = { removeReaction } as unknown as LarkChannel;

    expect(tracker.shouldSendQueuedAck('chat-1')).toBe(true);
    tracker.markQueuedAckSent('chat-1');
    expect(tracker.shouldSendQueuedAck('chat-1')).toBe(false);

    clock += 14_999;
    expect(tracker.shouldSendQueuedAck('chat-1')).toBe(false);

    clock += 1;
    expect(tracker.shouldSendQueuedAck('chat-1')).toBe(true);

    tracker.trackQueuedReaction('chat-1', 'om_1', Promise.resolve('rx_1'));
    tracker.trackQueuedReaction('chat-1', 'om_2', Promise.resolve(undefined));
    tracker.clearScope('chat-1', fakeChannel);

    await Promise.resolve();
    await Promise.resolve();
    expect(removeReaction).toHaveBeenCalledTimes(1);
    expect(removeReaction).toHaveBeenCalledWith('om_1', 'rx_1');
    expect(tracker.shouldSendQueuedAck('chat-1')).toBe(true);
  });
});
