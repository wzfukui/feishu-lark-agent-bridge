import type { RunState } from '../card/run-state';
import { renderText } from '../card/text-renderer';
import { log } from '../core/logger';

/**
 * Feishu CardKit 2.0 `streaming_mode: true` auto-closes 10 minutes after card
 * creation, and `@larksuite/channel`'s `updateCardElementContent` ignores
 * non-zero API codes returned after expiry. Proactively roll over to a fresh
 * streaming card at 8.5 minutes (leaving a 90s margin before Feishu's 10m
 * cutoff) so long-running turns never freeze on stale progress or silently drop
 * `/stop` (`_⏹ 已被中断_`) / final replies.
 */
export const MARKDOWN_STREAM_ROLLOVER_MS = 8.5 * 60_000;
export const ROLLOVER_CONTINUATION_NOTICE = '_⏳ 任务仍在运行，后续进度将在下方新消息继续…_';

export interface MarkdownStreamCtrl {
  setContent(markdown: string): Promise<void>;
}

export interface LazyMarkdownProgress {
  readonly settled: Promise<unknown>;
  opened(): boolean;
  abandoned(): boolean;
  abandon(): void;
}

export interface RollingMarkdownStream {
  readonly progress: LazyMarkdownProgress;
  producerStarted(): boolean;
  onState(rawState: RunState): Promise<void>;
  finish(): void;
  continuationState(rawState: RunState): RunState;
}

interface StreamSegment {
  readonly index: number;
  readonly blockOffset: number;
  readonly openedAt: number;
  readonly promise: Promise<unknown>;
  readonly done: Promise<void>;
  readonly closeGate: () => void;
  ctrl?: MarkdownStreamCtrl;
  producerStarted: boolean;
  abandoned: boolean;
  rolledOver: boolean;
  closed: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export function sliceRunState(state: RunState, blockOffset: number): RunState {
  if (blockOffset <= 0) return state;
  return {
    ...state,
    blocks: state.blocks.slice(blockOffset),
  };
}

export function settledBlockCount(blocks: RunState['blocks'], fromIndex: number): number {
  let idx = fromIndex;
  while (idx < blocks.length) {
    const block = blocks[idx];
    if (!block) break;
    if (block.kind === 'tool' && block.tool.status === 'running') break;
    if (block.kind === 'text' && block.streaming) break;
    idx++;
  }
  return idx;
}

function shouldOpenSegment(state: RunState): boolean {
  if (state.terminal !== 'running') return false;
  return renderText({ ...state, footer: null }).trim() !== '';
}

function renderRolloverSnapshot(segmentState: RunState): string {
  const base = renderText({ ...segmentState, footer: null }).trim();
  return base ? `${base}\n\n${ROLLOVER_CONTINUATION_NOTICE}` : ROLLOVER_CONTINUATION_NOTICE;
}

export function createRollingMarkdownStream(input: {
  scope: string;
  filterForPrefs: (state: RunState) => RunState;
  openStream: (producer: (ctrl: MarkdownStreamCtrl) => Promise<void>) => Promise<unknown>;
  rolloverMs?: number;
}): RollingMarkdownStream {
  const rolloverMs = input.rolloverMs ?? MARKDOWN_STREAM_ROLLOVER_MS;

  let blockOffset = 0;
  let segmentCounter = 0;
  let latestFiltered: RunState | undefined;
  let current: StreamSegment | undefined;
  let finished = false;
  let outerSettled = false;

  let resolveOuter!: (value: unknown) => void;
  let rejectOuter!: (reason?: unknown) => void;
  const settled = new Promise<unknown>((resolve, reject) => {
    resolveOuter = (value) => {
      if (outerSettled) return;
      outerSettled = true;
      resolve(value);
    };
    rejectOuter = (reason) => {
      if (outerSettled) return;
      outerSettled = true;
      reject(reason);
    };
  });
  // Avoid unhandled rejection if the outer stream fails before a consumer attaches.
  settled.catch(() => {});

  const clearTimer = (seg: StreamSegment | undefined): void => {
    if (!seg?.timer) return;
    clearTimeout(seg.timer);
    seg.timer = undefined;
  };

  const rollover = async (seg: StreamSegment): Promise<void> => {
    if (finished || seg.closed || current !== seg) return;
    seg.closed = true;
    seg.rolledOver = true;
    clearTimer(seg);
    current = undefined;

    const snapshot = latestFiltered;
    let closingMarkdown: string | undefined;
    if (snapshot) {
      const segSlice = sliceRunState(snapshot, seg.blockOffset);
      closingMarkdown = renderRolloverSnapshot(segSlice);
      blockOffset = settledBlockCount(snapshot.blocks, seg.blockOffset);
    }

    log.info('outbound', 'progress-stream-rollover', {
      scope: input.scope,
      mode: 'markdown',
      segmentIndex: seg.index,
      blockOffset,
      elapsedMs: Date.now() - seg.openedAt,
    });

    if (seg.ctrl && closingMarkdown !== undefined) {
      await seg.ctrl.setContent(closingMarkdown).catch(() => {});
    }
    seg.closeGate();
  };

  const openSegment = (): StreamSegment => {
    const index = ++segmentCounter;
    const offset = blockOffset;
    let closeGate!: () => void;
    const done = new Promise<void>((resolve) => {
      closeGate = resolve;
    });

    const seg: StreamSegment = {
      index,
      blockOffset: offset,
      openedAt: Date.now(),
      promise: Promise.resolve(),
      done,
      closeGate,
      producerStarted: false,
      abandoned: false,
      rolledOver: false,
      closed: false,
    };

    log.info('outbound', 'progress-stream-open', {
      scope: input.scope,
      mode: 'markdown',
      ...(index > 1 ? { segmentIndex: index } : {}),
    });

    const promise = input.openStream(async (ctrl) => {
      seg.producerStarted = true;
      if (seg.abandoned || seg.rolledOver) return;
      seg.ctrl = ctrl;
      if (!finished && rolloverMs > 0) {
        seg.timer = setTimeout(() => {
          void rollover(seg);
        }, rolloverMs);
        seg.timer.unref?.();
      }
      if (latestFiltered) {
        await ctrl.setContent(renderText(sliceRunState(latestFiltered, seg.blockOffset)));
      }
      await seg.done;
    });

    (seg as { promise: Promise<unknown> }).promise = promise;

    promise.then(
      (result) => {
        clearTimer(seg);
        if (seg.rolledOver) return;
        if (current === seg) resolveOuter(result);
      },
      (err) => {
        clearTimer(seg);
        if (seg.rolledOver) {
          log.fail('stream', err, {
            mode: 'markdown',
            step: 'rollover-close',
            segmentIndex: seg.index,
          });
          return;
        }
        if (current === seg) rejectOuter(err);
      },
    );

    current = seg;
    return seg;
  };

  const progress: LazyMarkdownProgress = {
    settled,
    opened: () => current !== undefined,
    abandoned: () => current?.abandoned ?? false,
    abandon: () => {
      if (!current) return;
      current.abandoned = true;
      clearTimer(current);
      current.closeGate();
    },
  };

  return {
    progress,
    producerStarted: () => current?.producerStarted ?? false,
    async onState(rawState: RunState): Promise<void> {
      const filtered = input.filterForPrefs(rawState);
      latestFiltered = filtered;
      const segSlice = sliceRunState(filtered, blockOffset);

      if (!current) {
        if (shouldOpenSegment(segSlice)) {
          openSegment();
        }
        return;
      }

      if (!current.closed && current.ctrl) {
        await current.ctrl.setContent(renderText(sliceRunState(filtered, current.blockOffset)));
      }
    },
    finish(): void {
      if (finished) return;
      finished = true;
      if (!current) return;
      clearTimer(current);
      current.closed = true;
      current.closeGate();
    },
    continuationState(rawState: RunState): RunState {
      return sliceRunState(input.filterForPrefs(rawState), blockOffset);
    },
  };
}
