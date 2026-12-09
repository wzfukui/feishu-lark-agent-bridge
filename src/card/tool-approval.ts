import type { AgentEvent } from '../agent/types';

const APPROVAL_ACTION = 'agy-tool-approval';
type ApprovalEvent = Extract<AgentEvent, { type: 'tool_approval' }>;

export function parseToolApprovalAction(action: string): { id: string; allow: boolean } | undefined {
  const match = /^agy-tool-approval\.([a-f0-9]{32})\.(allow|reject)$/.exec(action);
  return match?.[1] ? { id: match[1], allow: match[2] === 'allow' } : undefined;
}

export function toolApprovalCard(event: ApprovalEvent, sign: (action: string) => string): object {
  const buttons = [
    { choice: 'allow', label: '允许一次', style: 'primary' },
    { choice: 'reject', label: '拒绝', style: 'default' },
  ].map(({ choice, label, style }) => {
    const cmd = [APPROVAL_ACTION, event.id, choice].join('.');
    return {
      tag: 'button',
      type: style,
      text: { tag: 'plain_text', content: label },
      behaviors: [{ type: 'callback', value: { cmd, __bridge_cb: true, bridge_token: sign(cmd) } }],
    };
  });

  return {
    schema: '2.0',
    header: {
      title: { tag: 'plain_text', content: 'Antigravity 请求调用工具' },
    },
    body: {
      elements: [
        { tag: 'div', text: { tag: 'plain_text', content: event.description } },
        ...buttons,
      ],
    },
  };
}
