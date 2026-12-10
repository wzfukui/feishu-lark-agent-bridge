import { createToolUseEvent } from '../tool-contract';
import type { AgentEvent } from '../types';
import { objectValue, type AcpObject } from './acp';

export class AgyEvents {
  private readonly startedTools = new Set<string>();
  private readonly toolDetails = new Map<string, AcpObject>();
  private readonly finishedTools = new Set<string>();
  hasText = false;

  update(update: AcpObject): AgentEvent[] {
    const content = objectValue(update.content);
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        if (content?.type !== 'text' || typeof content.text !== 'string' || !content.text) return [];
        if (update.sessionUpdate === 'agent_thought_chunk') {
          return [{ type: 'thinking', delta: content.text }];
        }
        this.hasText = this.hasText || Boolean(content.text.trim());
        return [{ type: 'text', delta: content.text }];
      }
      case 'tool_call':
      case 'tool_call_update':
        return this.tool(update);
      default:
        return [];
    }
  }

  approvalDescription(request: AcpObject): string | undefined {
    const id = request.toolCallId;
    const previous = typeof id === 'string' ? this.toolDetails.get(id) : undefined;
    const details = { ...previous, ...request };
    const detail = details.rawInput;
    if (detail == null || (typeof detail === 'object' && Object.keys(detail).length === 0)) {
      return undefined;
    }
    const label = typeof details.title === 'string' ? details.title : 'AGY 工具';
    const input = typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2);
    const text = label + '\n' + input;
    return text.length <= 2500 ? text : undefined;
  }

  private tool(update: AcpObject): AgentEvent[] {
    const id = update.toolCallId;
    if (typeof id !== 'string' || this.finishedTools.has(id)) return [];
    this.toolDetails.set(id, { ...this.toolDetails.get(id), ...update });
    const events: AgentEvent[] = [];
    const isFinal = update.status === 'completed' || update.status === 'failed' ||
      update.status === 'cancelled';
    if (!this.startedTools.has(id)) {
      this.startedTools.add(id);
      const name = [update.name, update.title, update.kind].find(
        (value): value is string => typeof value === 'string' && value.length > 0,
      ) ?? 'AGY tool';
      const locations = Array.isArray(update.locations)
        ? update.locations
            .map((entry) => objectValue(entry))
            .filter((entry): entry is AcpObject => Boolean(entry))
        : undefined;
      events.push(
        createToolUseEvent(id, name, update.rawInput ?? update.locations ?? {}, {
          title: typeof update.title === 'string' ? update.title : undefined,
          kind: typeof update.kind === 'string' ? update.kind : undefined,
          locations,
        }),
      );
    }
    if (isFinal) {
      this.finishedTools.add(id);
      this.toolDetails.delete(id);
      const output = Array.isArray(update.content)
        ? update.content.map((entry) => {
          const block = objectValue(objectValue(entry)?.content);
          return block?.type === 'text' && typeof block.text === 'string' ? block.text : '';
        }).filter(Boolean).join('\n')
        : '';
      events.push({
        type: 'tool_result',
        id,
        output: output || toolOutput(update.rawOutput),
        isError: update.status !== 'completed',
      });
    }
    return events;
  }
}

export function readTurnUsage(result: AcpObject): AgentEvent | undefined {
  const usage = objectValue(result.usage);
  if (!usage) return undefined;
  const inputTokens = tokens(usage.inputTokens);
  const outputTokens = tokens(usage.outputTokens);
  const cachedInputTokens = tokens(usage.cachedInputTokens ?? usage.cacheReadInputTokens);
  const reasoningOutputTokens = tokens(usage.reasoningOutputTokens ?? usage.thoughtTokens);
  if ([inputTokens, outputTokens, cachedInputTokens, reasoningOutputTokens].every((v) => v === undefined)) {
    return undefined;
  }
  return { type: 'usage', inputTokens, outputTokens, cachedInputTokens, reasoningOutputTokens };
}

function tokens(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function toolOutput(raw: unknown): string {
  return raw === undefined ? '' : typeof raw === 'string' ? raw : JSON.stringify(raw);
}
