import { describe, expect, it } from 'vitest';
import { helpCard, statusCard, type StatusInfo } from '../../../src/card/templates.js';

interface CardButton {
  tag: 'button';
  text: { tag: 'plain_text'; content: string };
  type: string;
  value: Record<string, unknown>;
}

interface ActionRow {
  tag: 'action';
  actions: CardButton[];
}

interface CardJson {
  elements: Array<{ tag: string; actions?: CardButton[] }>;
}

function actionRows(card: object): ActionRow[] {
  return (card as CardJson).elements.filter(
    (el): el is ActionRow => el.tag === 'action' && Array.isArray(el.actions),
  );
}

function baseStatusInfo(overrides: Partial<StatusInfo> = {}): StatusInfo {
  return {
    profileName: 'agy',
    cwd: '/tmp/work',
    sessionId: 'sess-12345678',
    sessionStale: false,
    agentName: 'Google Antigravity',
    runtimeAccess: { label: 'access', value: 'full · ACP (auto)' },
    activeRun: false,
    queuedMessages: 0,
    ownerState: 'ok owner=present',
    scope: 'oc_chat_1',
    chatMode: 'group',
    ...overrides,
  };
}

describe('statusCard and helpCard action buttons', () => {
  it('renders two rows of 4 buttons on statusCard with reconnect when idle', () => {
    const rows = actionRows(statusCard(baseStatusInfo()));
    expect(rows).toHaveLength(2);
    expect(rows[0]!.actions).toHaveLength(4);
    expect(rows[1]!.actions).toHaveLength(4);

    expect(rows[0]!.actions.map((b) => ({ text: b.text.content, cmd: b.value.cmd, type: b.type }))).toEqual([
      { text: '🆕 新会话', cmd: 'new', type: 'primary' },
      { text: '🔁 恢复会话', cmd: 'resume', type: 'default' },
      { text: '📂 工作目录', cmd: 'ws.list', type: 'default' },
      { text: '💡 帮助', cmd: 'help', type: 'default' },
    ]);

    expect(rows[1]!.actions.map((b) => ({ text: b.text.content, cmd: b.value.cmd, type: b.type }))).toEqual([
      { text: '📈 进展', cmd: 'progress', type: 'default' },
      { text: '⚙️ 配置', cmd: 'config', type: 'default' },
      { text: '🖥️ Bot列表', cmd: 'ps', type: 'default' },
      { text: '🔄 重连', cmd: 'reconnect', type: 'default' },
    ]);

    const allCmds = rows.flatMap((r) => r.actions.map((b) => String(b.value.cmd)));
    expect(allCmds).not.toContain('doctor');
    expect(allCmds).not.toContain('account');
    expect(allCmds).not.toContain('timeout');
  });

  it('switches statusCard second-row 4th button to danger stop when activeRun is true', () => {
    const rows = actionRows(statusCard(baseStatusInfo({ activeRun: true, queuedMessages: 0 })));
    expect(rows).toHaveLength(2);
    const fourth = rows[1]!.actions[3]!;
    expect(fourth.text.content).toBe('⏹ 停止');
    expect(fourth.value).toEqual({ cmd: 'stop' });
    expect(fourth.type).toBe('danger');
  });

  it('switches statusCard second-row 4th button to danger stop when queuedMessages > 0', () => {
    const rows = actionRows(statusCard(baseStatusInfo({ activeRun: false, queuedMessages: 2 })));
    expect(rows).toHaveLength(2);
    const fourth = rows[1]!.actions[3]!;
    expect(fourth.text.content).toBe('⏹ 停止');
    expect(fourth.value).toEqual({ cmd: 'stop' });
    expect(fourth.type).toBe('danger');
  });

  it('renders two rows of 4 buttons on helpCard without doctor/account/timeout', () => {
    const rows = actionRows(helpCard('Google Antigravity'));
    expect(rows).toHaveLength(2);
    expect(rows[0]!.actions).toHaveLength(4);
    expect(rows[1]!.actions).toHaveLength(4);

    expect(rows[0]!.actions.map((b) => ({ text: b.text.content, cmd: b.value.cmd, type: b.type }))).toEqual([
      { text: '📊 状态', cmd: 'status', type: 'primary' },
      { text: '🔁 恢复会话', cmd: 'resume', type: 'default' },
      { text: '📂 工作目录', cmd: 'ws.list', type: 'default' },
      { text: '🆕 新会话', cmd: 'new', type: 'default' },
    ]);

    expect(rows[1]!.actions.map((b) => ({ text: b.text.content, cmd: b.value.cmd, type: b.type }))).toEqual([
      { text: '📈 进展', cmd: 'progress', type: 'default' },
      { text: '⚙️ 配置', cmd: 'config', type: 'default' },
      { text: '🖥️ Bot列表', cmd: 'ps', type: 'default' },
      { text: '🔄 重连', cmd: 'reconnect', type: 'default' },
    ]);

    const allCmds = rows.flatMap((r) => r.actions.map((b) => String(b.value.cmd)));
    expect(allCmds).not.toContain('doctor');
    expect(allCmds).not.toContain('account');
    expect(allCmds).not.toContain('timeout');
  });
});
