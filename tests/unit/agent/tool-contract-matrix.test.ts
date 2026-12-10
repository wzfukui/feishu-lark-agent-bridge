import { describe, expect, it } from 'vitest';
import { AgyEvents } from '../../../src/agent/agy/events.js';
import { translateEvent as translateClaudeEvent } from '../../../src/agent/claude/stream-json.js';
import { CodexJsonlTranslator } from '../../../src/agent/codex/jsonl.js';
import { KimiStreamTranslator } from '../../../src/agent/kimi/stream-json.js';
import { toolKindToCotIcon, type ToolKind } from '../../../src/agent/tool-contract.js';
import type { AgentEvent } from '../../../src/agent/types.js';
import { cotBriefToolTitle } from '../../../src/bot/cot.js';
import { initialState, reduce } from '../../../src/card/run-state.js';
import { toolBodyMd, toolHeaderText } from '../../../src/card/tool-render.js';
import type { AgentKind } from '../../../src/config/profile-schema.js';

interface ConformanceSample {
  label: string;
  translate: () => AgentEvent[];
  expectedKind: ToolKind;
  expectedCotIcon: string;
  expectedSummaryFragment: string;
  expectedBodyFragment: string;
}

/**
 * Exhaustive cross-agent conformance matrix keyed by `AgentKind`.
 * Adding a new agent to `AgentKind` fails TypeScript compilation here until
 * real protocol samples are added and verified across markdown, card, and COT.
 */
const CONFORMANCE_MATRIX: Record<AgentKind, ConformanceSample[]> = {
  claude: [
    {
      label: 'Bash command',
      translate: () => [
        ...translateClaudeEvent({
          type: 'assistant',
          message: {
            content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'git status --short' } }],
          },
        }),
      ],
      expectedKind: 'exec',
      expectedCotIcon: 'bash',
      expectedSummaryFragment: 'git status --short',
      expectedBodyFragment: '```bash\ngit status --short\n```',
    },
    {
      label: 'Read file',
      translate: () => [
        ...translateClaudeEvent({
          type: 'assistant',
          message: {
            content: [{ type: 'tool_use', id: 'c2', name: 'Read', input: { file_path: '/repo/src/index.ts' } }],
          },
        }),
      ],
      expectedKind: 'read',
      expectedCotIcon: 'read',
      expectedSummaryFragment: '/repo/src/index.ts',
      expectedBodyFragment: '**File** `/repo/src/index.ts`',
    },
  ],
  codex: [
    {
      label: 'command_execution',
      translate: () => {
        const translator = new CodexJsonlTranslator();
        return translator.translate({
          type: 'item.started',
          item: { id: 'x1', type: 'command_execution', command: 'pnpm test' },
        });
      },
      expectedKind: 'exec',
      expectedCotIcon: 'bash',
      expectedSummaryFragment: 'pnpm test',
      expectedBodyFragment: '```bash\npnpm test\n```',
    },
  ],
  kimi: [
    {
      label: 'Bash command',
      translate: () => {
        const translator = new KimiStreamTranslator();
        return translator.translate({
          role: 'assistant',
          tool_calls: [{ id: 'k1', function: { name: 'Bash', arguments: '{"command":"ls -la"}' } }],
        });
      },
      expectedKind: 'exec',
      expectedCotIcon: 'bash',
      expectedSummaryFragment: 'ls -la',
      expectedBodyFragment: '```bash\nls -la\n```',
    },
    {
      label: 'Edit file',
      translate: () => {
        const translator = new KimiStreamTranslator();
        return translator.translate({
          role: 'assistant',
          tool_calls: [{ id: 'k2', function: { name: 'Edit', arguments: '{"file_path":"/repo/app.ts"}' } }],
        });
      },
      expectedKind: 'write',
      expectedCotIcon: 'write',
      expectedSummaryFragment: '/repo/app.ts',
      expectedBodyFragment: '**File** `/repo/app.ts`',
    },
  ],
  agy: [
    {
      label: 'run_command (PascalCase CommandLine)',
      translate: () => {
        const translator = new AgyEvents();
        return translator.update({
          sessionUpdate: 'tool_call',
          toolCallId: 'a1',
          name: 'run_command',
          kind: 'execute',
          title: 'echo hi',
          status: 'in_progress',
          rawInput: { CommandLine: 'python3 build_script.py', toolSummary: 'Build script' },
        });
      },
      expectedKind: 'exec',
      expectedCotIcon: 'bash',
      expectedSummaryFragment: 'python3 build_script.py',
      expectedBodyFragment: '```bash\npython3 build_script.py\n```',
    },
    {
      label: 'read_file (PascalCase Path + line range)',
      translate: () => {
        const translator = new AgyEvents();
        return translator.update({
          sessionUpdate: 'tool_call',
          toolCallId: 'a2',
          name: 'read_file',
          kind: 'read',
          title: 'File package.json',
          status: 'in_progress',
          locations: [{ path: '/repo/package.json' }],
          rawInput: { Path: '/repo/package.json', StartLine: 1, EndLine: 20 },
        });
      },
      expectedKind: 'read',
      expectedCotIcon: 'read',
      expectedSummaryFragment: '/repo/package.json:1-20',
      expectedBodyFragment: '**File** `/repo/package.json`',
    },
    {
      label: 'edit_file (PascalCase Path)',
      translate: () => {
        const translator = new AgyEvents();
        return translator.update({
          sessionUpdate: 'tool_call',
          toolCallId: 'a3',
          name: 'edit_file',
          kind: 'edit',
          status: 'in_progress',
          rawInput: { Path: '/repo/drafts/build_script.py' },
        });
      },
      expectedKind: 'write',
      expectedCotIcon: 'write',
      expectedSummaryFragment: '/repo/drafts/build_script.py',
      expectedBodyFragment: '**File** `/repo/drafts/build_script.py`',
    },
    {
      label: 'update_steps (active checklist step)',
      translate: () => {
        const translator = new AgyEvents();
        return translator.update({
          sessionUpdate: 'tool_call',
          toolCallId: 'a4',
          name: 'update_steps',
          status: 'in_progress',
          rawInput: {
            steps: [
              { title: '读取大纲', status: 'done' },
              { title: '逐条自查复验', status: 'in_progress' },
            ],
          },
        });
      },
      expectedKind: 'plan',
      expectedCotIcon: 'task',
      expectedSummaryFragment: '逐条自查复验 (1/2)',
      expectedBodyFragment: '**Steps** 逐条自查复验 (1/2)',
    },
    {
      label: 'invoke_subagent (Role)',
      translate: () => {
        const translator = new AgyEvents();
        return translator.update({
          sessionUpdate: 'tool_call',
          toolCallId: 'a5',
          name: 'invoke_subagent',
          status: 'in_progress',
          rawInput: { Role: '剧本复验审稿员', TypeName: 'research' },
        });
      },
      expectedKind: 'agent',
      expectedCotIcon: 'task',
      expectedSummaryFragment: '剧本复验审稿员',
      expectedBodyFragment: '**Role** 剧本复验审稿员',
    },
  ],
};

describe('cross-agent tool rendering conformance matrix', () => {
  for (const [agentKind, samples] of Object.entries(CONFORMANCE_MATRIX) as Array<
    [AgentKind, ConformanceSample[]]
  >) {
    describe(agentKind, () => {
      for (const sample of samples) {
        it(`renders header summary, card body detail, and COT metadata for ${sample.label}`, () => {
          const events = sample.translate();
          const toolUse = events.find((e) => e.type === 'tool_use');
          expect(toolUse).toBeDefined();
          if (!toolUse || toolUse.type !== 'tool_use') return;

          expect(toolUse.kind).toBe(sample.expectedKind);
          expect(toolUse.summary).toContain(sample.expectedSummaryFragment);

          const state = reduce(initialState, toolUse);
          const block = state.blocks[0];
          expect(block?.kind).toBe('tool');
          if (!block || block.kind !== 'tool') return;

          const header = toolHeaderText(block.tool);
          expect(header).toContain(`**${toolUse.name}** — `);
          expect(header).toContain(sample.expectedSummaryFragment);

          const body = toolBodyMd(block.tool);
          expect(body).toContain(sample.expectedBodyFragment);

          const cotTitle = cotBriefToolTitle(
            toolUse.name,
            toolUse.input,
            'running',
            toolUse.summary,
            toolUse.kind,
          );
          expect(cotTitle).toContain(sample.expectedSummaryFragment);
          expect(toolKindToCotIcon(toolUse.kind, toolUse.name)).toBe(sample.expectedCotIcon);
        });
      }
    });
  }
});
