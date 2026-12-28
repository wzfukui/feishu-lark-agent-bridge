import type { CardActionEvent } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActiveRuns } from '../../../src/bot/active-runs.js';
import type { ChatModeCache } from '../../../src/bot/chat-mode-cache.js';
import { PendingQueue } from '../../../src/bot/pending-queue.js';
import { CallbackAuth } from '../../../src/card/callback-auth.js';
import { CallbackNonceStore } from '../../../src/card/callback-store.js';
import { toolApprovalCard } from '../../../src/card/tool-approval.js';
import { handleCardAction } from '../../../src/card/dispatcher.js';
import type { Controls } from '../../../src/commands/index.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { FakeAgentAdapter, type FakeAgentRun } from '../../helpers/fake-agent.js';
import { createFakeChannel, type FakeChannel } from '../../helpers/fake-channel.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';

const cleanups: Array<() => Promise<void>> = [];

describe('signed card callback dispatch', () => {
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  it('runs built-in command callbacks only when the bridge token verifies', async () => {
    const h = await createHarness();
    const activeRun = h.agent.run({ runId: 'run-active', prompt: 'running' }) as FakeAgentRun;
    h.activeRuns.register('oc_group', activeRun);

    await h.dispatch({
      cmd: 'stop',
      __bridge_cb: true,
      bridge_token: h.token('stop'),
    });

    expect(activeRun.stopped).toBe(true);

    const deniedRun = h.agent.run({ runId: 'run-active', prompt: 'running' }) as FakeAgentRun;
    h.activeRuns.register('oc_group', deniedRun);
    await h.dispatch({
      cmd: 'stop',
      __bridge_cb: true,
      bridge_token: h.token('stop', { operatorOpenId: 'ou_other' }),
    });

    expect(deniedRun.stopped).toBe(false);
  });

  it('forwards signed bridge callbacks without leaking auth fields into the agent payload', async () => {
    const h = await createHarness();
    const activeRun = h.agent.run({ runId: 'run-active', prompt: 'running' });
    h.activeRuns.register('oc_group', activeRun);

    await h.dispatch(
      {
        __bridge_cb: true,
        bridge_token: h.token('agent_callback', { nonce: 'nonce-agent' }),
        choice: 'a',
      },
      { note: 'from form' },
    );

    const queued = h.pending.cancel('oc_group');
    expect(queued).toHaveLength(1);
    expect(queued[0]?.content).toBe('[card-click] {"choice":"a","form_value":{"note":"from form"}}');
    expect(queued[0]?.chatType).toBe('group');
  });

  it('drops legacy Claude callback markers before command dispatch', async () => {
    const h = await createHarness();
    const activeRun = h.agent.run({ runId: 'run-active', prompt: 'running' }) as FakeAgentRun;
    h.activeRuns.register('oc_group', activeRun);

    await h.dispatch({
      __claude_cb: true,
      cmd: 'stop',
    });

    expect(activeRun.stopped).toBe(false);
    expect(h.pending.cancel('oc_group')).toHaveLength(0);
  });

  it('scopes topic-group callbacks by the carrier message thread_id', async () => {
    const h = await createHarness({ chatMode: 'topic' });
    // The dispatcher must read items[0].thread_id from the raw message get to
    // compose the `${chatId}:${threadId}` scope. A regression here (e.g. using
    // channel.fetchMessage, whose normalized shape drops thread_id) would fall
    // back to the bare chatId and route the click into the wrong session.
    h.channel.rawThreadIds.set('om_card', 'th_topic');
    h.activeRuns.register('oc_group:th_topic', h.agent.run({ runId: 'run-active', prompt: 'running' }));

    await h.dispatch({
      __bridge_cb: true,
      bridge_token: h.token('agent_callback', { nonce: 'nonce-topic', scope: 'oc_group:th_topic' }),
      choice: 'a',
    });

    expect(h.pending.cancel('oc_group')).toHaveLength(0);
    const queued = h.pending.cancel('oc_group:th_topic');
    expect(queued).toHaveLength(1);
    expect(queued[0]?.content).toBe('[card-click] {"choice":"a"}');
  });

  it('sends a signed AGY approval to the live run exactly once without enqueuing a chat turn', async () => {
    const h = await createHarness({ chatMode: 'p2p', agy: true });
    const approve = vi.fn(() => true);
    const run = h.agent.run({ runId: 'run-active', prompt: 'running' });
    Object.assign(run, { respondToToolApproval: approve });
    h.activeRuns.register('oc_group', run);
    const id = 'a'.repeat(32);
    const card = toolApprovalCard({ type: 'tool_approval', id, description: 'printf TEST' }, h.token);
    const [, button] = (card as { body: { elements: Array<{ behaviors?: Array<{ value: Record<string, unknown> }> }> } }).body.elements;
    const value = button?.behaviors?.[0]?.value;
    expect(value).toBeDefined();
    const cmd = 'agy-tool-approval.' + id + '.allow';

    await h.dispatch({ cmd });
    await h.dispatch({ cmd, bridge_token: h.token(cmd, { operatorOpenId: 'ou_other' }) });
    await h.dispatch({ ...value, cmd: 'agy-tool-approval.' + 'b'.repeat(32) + '.allow' });
    expect(approve).not.toHaveBeenCalled();
    await h.dispatch(value!);
    await h.dispatch(value!);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve).toHaveBeenCalledWith(id, true);
    expect(h.pending.cancel('oc_group')).toHaveLength(0);
  });

  it('rejects bridge callbacks when callback auth is unavailable', async () => {
    const h = await createHarness({ callbackAuth: false });
    const activeRun = h.agent.run({ runId: 'run-active', prompt: 'running' }) as FakeAgentRun;
    h.activeRuns.register('oc_group', activeRun);

    await h.dispatch({
      __bridge_cb: true,
      choice: 'unsafe',
    });

    expect(activeRun.stopped).toBe(false);
    expect(h.pending.cancel('oc_group')).toHaveLength(0);
  });

  it('denies non-admin clicks on admin status/help buttons while allowing progress', async () => {
    const h = await createHarness();
    const restartSpy = vi.spyOn(h.controls, 'restart');

    for (const cmd of ['config', 'ps', 'reconnect', 'ws.list']) {
      await h.dispatch({ cmd });
    }
    expect(h.channel.sent).toEqual([]);
    expect(restartSpy).not.toHaveBeenCalled();

    await h.dispatch({ cmd: 'progress' });
    expect(h.channel.sent).toHaveLength(1);
    expect(JSON.stringify(h.channel.sent[0]?.content)).toContain('当前会话没有正在执行的任务');
  });

  it('opens config form from status/help button for admins without recalling the carrier card', async () => {
    const h = await createHarness();
    const recallMessage = vi.fn(async () => {});
    Object.assign(h.channel, { recallMessage });

    await h.dispatch({ cmd: 'config' }, undefined, 'ou_owner');

    expect(recallMessage).not.toHaveBeenCalled();
    expect(h.channel.sent).toHaveLength(1);
    expect(h.channel.sent[0]?.options).toMatchObject({ replyTo: 'om_card' });
  });

  it('scopes topic-group stop button to the carrier topic without affecting other topics', async () => {
    const h = await createHarness({ chatMode: 'topic' });
    h.channel.rawThreadIds.set('om_card', 'th_topic_1');
    const run1 = h.agent.run({ runId: 'run-1', prompt: 't1' }) as FakeAgentRun;
    const run2 = h.agent.run({ runId: 'run-2', prompt: 't2' }) as FakeAgentRun;
    h.activeRuns.register('oc_group:th_topic_1', run1);
    h.activeRuns.register('oc_group:th_topic_2', run2);
    h.pending.block('oc_group:th_topic_1');
    h.pending.push('oc_group:th_topic_1', { messageId: 'om_q1', content: 'q1' } as never);
    h.pending.block('oc_group:th_topic_2');
    h.pending.push('oc_group:th_topic_2', { messageId: 'om_q2', content: 'q2' } as never);

    await h.dispatch({ cmd: 'stop' });

    expect(run1.stopped).toBe(true);
    expect(run2.stopped).toBe(false);
    expect(h.pending.size('oc_group:th_topic_1')).toBe(0);
    expect(h.pending.size('oc_group:th_topic_2')).toBe(1);
    expect(JSON.stringify(h.channel.sent.at(-1)?.content)).toContain('并取消了 1 条排队消息');
  });
});

type Harness = {
  tmp: TmpProfile;
  channel: FakeChannel;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  activeRuns: ActiveRuns;
  agent: FakeAgentAdapter;
  controls: Controls;
  pending: PendingQueue;
  auth: CallbackAuth;
  dispatch(
    value: Record<string, unknown>,
    formValue?: Record<string, unknown>,
    operatorOpenId?: string,
  ): Promise<void>;
  token(
    action: string,
    overrides?: { operatorOpenId?: string; nonce?: string; scope?: string },
  ): string;
};

async function createHarness(
  opts: { callbackAuth?: boolean; chatMode?: 'p2p' | 'group' | 'topic'; agy?: boolean } = {},
): Promise<Harness> {
  const tmp = await createTmpProfile('callback-dispatch-test-');
  const channel = createFakeChannel();
  const sessions = new SessionStore(`${tmp.profile}/sessions.json`);
  const workspaces = new WorkspaceStore(`${tmp.profile}/workspaces.json`);
  const activeRuns = new ActiveRuns();
  const agent = new FakeAgentAdapter(opts.agy ? { id: 'agy' } : {});
  const pending = new PendingQueue(60_000, () => {});
  const store = new CallbackNonceStore(`${tmp.profile}/callback-nonces.json`);
  const controls = {
    profile: 'claude',
    profileConfig: createDefaultProfileConfig({
      agentKind: opts.agy ? 'agy' : 'claude',
      accounts: { app: { id: 'app-id', secret: 'secret', tenant: 'feishu' } },
      access: { allowedChats: ['oc_group'], ...(opts.agy ? { allowedUsers: ['ou_operator'] } : {}) },
      ...(opts.agy ? { permissions: { agy: { approvalMode: 'ask' as const } } } : {}),
    }),
    botOwnerId: 'ou_owner',
    ownerRefreshState: 'ok',
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath: `${tmp.profile}/config.json`,
    cfg: createDefaultProfileConfig({
      agentKind: opts.agy ? 'agy' : 'claude',
      accounts: { app: { id: 'app-id', secret: 'secret', tenant: 'feishu' } },
      access: { allowedChats: ['oc_group'], ...(opts.agy ? { allowedUsers: ['ou_operator'] } : {}) },
      ...(opts.agy ? { permissions: { agy: { approvalMode: 'ask' as const } } } : {}),
    }),
    processId: 'proc-1',
  } satisfies Controls;
  let nonce = 'nonce-stop';
  const auth = new CallbackAuth({
    keys: [{ version: 1, secret: 'secret-1' }],
    nonceStore: store,
    now: () => 1000,
    createNonce: () => nonce,
  });
  const chatModeCache = {
    resolve: async () => opts.chatMode ?? 'group',
  } as unknown as ChatModeCache;
  cleanups.push(async () => {
    pending.cancelAll();
    await Promise.all([sessions.flush(), workspaces.flush(), store.flush()]);
    await tmp.cleanup();
  });

  return {
    tmp,
    channel,
    sessions,
    workspaces,
    activeRuns,
    agent,
    controls,
    pending,
    auth,
    token: (action, overrides = {}) => {
      nonce = overrides.nonce ?? `nonce-${action}`;
      return auth.sign({
        runId: 'run-active',
        scope: overrides.scope ?? 'oc_group',
        chatId: 'oc_group',
        operatorOpenId: overrides.operatorOpenId ?? 'ou_operator',
        action,
        policyFingerprint: 'fp-1',
        ttlMs: 60_000,
      });
    },
    dispatch: (value, formValue, operatorOpenId) =>
      handleCardAction({
        channel: channel as unknown as Parameters<typeof handleCardAction>[0]['channel'],
        evt: cardEvent(value, formValue, operatorOpenId),
        sessions,
        workspaces,
        activeRuns,
        agent,
        controls,
        pending,
        chatModeCache,
        ...(opts.callbackAuth === false ? {} : { callbackAuth: auth }),
        callbackPolicyFingerprint: 'fp-1',
      }),
  };
}

function cardEvent(
  value: Record<string, unknown>,
  formValue?: Record<string, unknown>,
  operatorOpenId = 'ou_operator',
): CardActionEvent {
  return {
    action: { value },
    chatId: 'oc_group',
    messageId: 'om_card',
    operator: {
      openId: operatorOpenId,
      name: operatorOpenId === 'ou_owner' ? 'Owner' : 'Operator',
    },
    raw: formValue ? { action: { form_value: formValue } } : undefined,
  } as unknown as CardActionEvent;
}
