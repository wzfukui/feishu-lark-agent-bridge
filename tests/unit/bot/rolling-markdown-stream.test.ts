import { describe, expect, it, vi } from 'vitest';
import {
  createRollingMarkdownStream,
  ROLLOVER_CONTINUATION_NOTICE,
  type MarkdownStreamCtrl,
} from '../../../src/bot/rolling-markdown-stream.js';
import { initialState, markInterrupted, reduce, type RunState } from '../../../src/card/run-state.js';
import { renderText } from '../../../src/card/text-renderer.js';

interface RecordedStream {
  contents: string[];
  closed: boolean;
}

function createFakeStreamOpener() {
  const streams: RecordedStream[] = [];
  const openStream = (producer: (ctrl: MarkdownStreamCtrl) => Promise<void>): Promise<{ messageId: string }> => {
    const rec: RecordedStream = { contents: [], closed: false };
    streams.push(rec);
    const id = `om_stream_${streams.length}`;
    return producer({
      setContent: async (md: string) => {
        rec.contents.push(md);
      },
    }).then(() => {
      rec.closed = true;
      return { messageId: id };
    });
  };
  return { streams, openStream };
}

function runTool(state: RunState, id: string, name: string, finish = true): RunState {
  let next = reduce(state, { type: 'tool_use', id, name, input: {} });
  if (finish) {
    next = reduce(next, { type: 'tool_result', id, output: 'ok', isError: false });
  }
  return next;
}

describe('createRollingMarkdownStream', () => {
  it('rolls over before TTL expiry and renders subsequent tools and /stop on the fresh card', async () => {
    vi.useFakeTimers();
    try {
      const { streams, openStream } = createFakeStreamOpener();
      const rolling = createRollingMarkdownStream({
        scope: 'oc_test',
        filterForPrefs: (s) => s,
        openStream,
        rolloverMs: 1000,
      });

      let state = runTool(initialState, 't1', 'read_file');
      state = reduce(state, { type: 'thinking', delta: 'thinking...' });
      await rolling.onState(state);

      expect(streams).toHaveLength(1);
      expect(streams[0]?.closed).toBe(false);
      expect(streams[0]?.contents.at(-1)).toContain('read_file');
      expect(streams[0]?.contents.at(-1)).toContain('正在思考');

      // Advance past rolloverMs — segment #1 should close cleanly before Feishu's 10m TTL.
      await vi.advanceTimersByTimeAsync(1000);
      expect(streams[0]?.closed).toBe(true);
      expect(streams[0]?.contents.at(-1)).toContain(ROLLOVER_CONTINUATION_NOTICE);
      expect(streams[0]?.contents.at(-1)).not.toContain('正在思考');
      expect(rolling.progress.opened()).toBe(false);

      // Next tool call opens a brand-new segment #2 without repeating tool #1.
      state = runTool(state, 't2', 'edit_file');
      await rolling.onState(state);

      expect(streams).toHaveLength(2);
      expect(streams[1]?.closed).toBe(false);
      expect(streams[1]?.contents.at(-1)).toContain('edit_file');
      expect(streams[1]?.contents.at(-1)).not.toContain('read_file');

      // /stop updates segment #2 live to _⏹ 已被中断_.
      state = markInterrupted(state);
      await rolling.onState(state);
      rolling.finish();
      await rolling.progress.settled;

      expect(streams[1]?.closed).toBe(true);
      expect(streams[1]?.contents.at(-1)).toContain('已被中断');
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves progress unopened after rollover when /stop arrives during silent thinking', async () => {
    vi.useFakeTimers();
    try {
      const { streams, openStream } = createFakeStreamOpener();
      const rolling = createRollingMarkdownStream({
        scope: 'oc_test',
        filterForPrefs: (s) => s,
        openStream,
        rolloverMs: 1000,
      });

      let state = runTool(initialState, 't1', 'write_file');
      state = reduce(state, { type: 'thinking', delta: 'long thought' });
      await rolling.onState(state);
      await vi.advanceTimersByTimeAsync(1000);

      expect(streams).toHaveLength(1);
      expect(streams[0]?.closed).toBe(true);
      expect(rolling.progress.opened()).toBe(false);

      // /stop arrives with no new blocks after rollover -> fallback delivers _⏹ 已被中断_.
      state = markInterrupted(state);
      await rolling.onState(state);
      rolling.finish();

      expect(rolling.progress.opened()).toBe(false);
      const fallbackText = renderText(rolling.continuationState(state));
      expect(fallbackText).toBe('_⏹ 已被中断_');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an in-flight running tool in the continuation after rollover', async () => {
    vi.useFakeTimers();
    try {
      const { streams, openStream } = createFakeStreamOpener();
      const rolling = createRollingMarkdownStream({
        scope: 'oc_test',
        filterForPrefs: (s) => s,
        openStream,
        rolloverMs: 1000,
      });

      let state = runTool(initialState, 't1', 'read_file', true);
      state = runTool(state, 't2', 'run_command', false);
      await rolling.onState(state);
      await vi.advanceTimersByTimeAsync(1000);

      expect(streams).toHaveLength(1);
      expect(streams[0]?.closed).toBe(true);

      // Tool #2 finishes after rollover -> opens segment #2 with tool #2 (not tool #1).
      state = reduce(state, { type: 'tool_result', id: 't2', output: 'done', isError: false });
      await rolling.onState(state);

      expect(streams).toHaveLength(2);
      expect(streams[1]?.contents.at(-1)).toContain('run_command');
      expect(streams[1]?.contents.at(-1)).not.toContain('read_file');

      state = reduce(state, { type: 'text', delta: '最终结果' });
      state = reduce(state, { type: 'done', terminationReason: 'normal' });
      await rolling.onState(state);
      rolling.finish();
      await rolling.progress.settled;

      expect(streams[1]?.closed).toBe(true);
      expect(streams[1]?.contents.at(-1)).toContain('最终结果');
    } finally {
      vi.useRealTimers();
    }
  });

  it('still renders final content when finish() runs before a slow-opening producer starts', async () => {
    let releaseOpen!: () => void;
    const openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    const rendered: string[] = [];
    const rolling = createRollingMarkdownStream({
      scope: 'oc_test',
      filterForPrefs: (s) => s,
      openStream: async (producer) => {
        await openGate;
        await producer({
          setContent: async (md) => {
            rendered.push(md);
          },
        });
        return { messageId: 'om_slow' };
      },
      rolloverMs: 60_000,
    });

    let state = reduce(initialState, { type: 'text', delta: 'ANSWER_ONCE' });
    await rolling.onState(state);
    state = reduce(state, { type: 'done', terminationReason: 'normal' });
    await rolling.onState(state);
    rolling.finish();

    releaseOpen();
    await rolling.progress.settled;

    expect(rendered).toHaveLength(1);
    expect(rendered[0]).toContain('ANSWER_ONCE');
  });
});
