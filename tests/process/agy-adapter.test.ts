import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgyAdapter } from '../../src/agent/agy/adapter.js';
import type { AgentEvent, AgentRun, AgentRunOptions } from '../../src/agent/types.js';

interface AgyFixture {
  dir: string;
  binary: string;
  receipt: string;
}

const cleanups: string[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((dir) =>
    rm(dir, { force: true, recursive: true, maxRetries: 5, retryDelay: 25 }),
  ));
});

describe('Antigravity ACP process contract', () => {
  it('follows the native AGY system default model when unset, appends bridge instructions, transfers images and streams one terminal event', async () => {
    const fake = await fakeAgy();
    const image = join(fake.dir, 'pixel.png');
    await writeFile(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j/c0AAAAASUVORK5CYII=', 'base64'));
    const adapter = new AgyAdapter({ binary: fake.binary });
    adapter.setBotIdentity({ openId: 'ou_own_bot' });
    const run = start(fake, { images: [image] }, adapter);

    expect(await collect(run)).toEqual([
      { type: 'system', cwd: fake.dir, sessionId: 'agy-conversation', model: 'gemini-4-neon-high' },
      { type: 'text', delta: '实测🔍' },
      { type: 'usage', inputTokens: 8, outputTokens: 3, cachedInputTokens: 2, reasoningOutputTokens: undefined },
      { type: 'done', sessionId: 'agy-conversation', terminationReason: 'normal' },
    ]);
    expect(await argv(fake)).toEqual(['acp', '--dangerously-skip-permissions']);
    const requests = await transcript(fake);
    expect(requests.map((r) => r.method)).toEqual([
      'initialize', 'session/new', 'session/set_config_option', 'session/prompt', 'session/close',
    ]);
    expect(requests[0]?.params?.clientCapabilities).toEqual({});
    expect(requests[1]?.params?._meta.antigravity.systemPrompt.append).toContain('ou_own_bot');
    expect(requests[2]?.params).toEqual({ sessionId: 'agy-conversation', configId: 'mode', value: 'default' });
    expect(requests[3]?.params?.prompt).toEqual([
      { type: 'text', text: 'quoted "text"; 中文' },
      { type: 'image', mimeType: 'image/png', data: (await readFile(image)).toString('base64') },
    ]);
  });

  it('resumes only the supplied session, reapplies mode and model, and drops replayed text', async () => {
    const fake = await fakeAgy();
    const run = start(fake, { sessionId: 'saved', model: 'gemini-4-carbon-medium' });
    const events = await collect(run);
    expect(events.filter((evt) => evt.type === 'text')).toEqual([{ type: 'text', delta: '实测🔍' }]);
    expect(events[0]).toMatchObject({ type: 'system', sessionId: 'saved', model: 'gemini-4-carbon-medium' });
    const requests = await transcript(fake);
    expect(requests[1]).toMatchObject({
      method: 'session/resume', params: { cwd: fake.dir, sessionId: 'saved' },
    });
    expect(requests.slice(2, 5).map((r) => [r.params?.configId, r.params?.value])).toEqual([
      ['model', 'gemini-4-carbon'], ['thought_level', 'medium'], ['mode', 'default'],
    ]);
  });

  it('rejects approval requests outside an interactive surface, including overlapping RPC IDs', async () => {
    const fake = await fakeAgy('permission');
    const events = await collect(start(fake, { agyApprovalMode: 'ask' }));
    expect(await argv(fake)).toEqual(['acp']);
    expect(events.some((evt) => evt.type === 'tool_approval')).toBe(false);
    expect(events).toContainEqual({ type: 'tool_result', id: 'tool1', output: 'tool denied', isError: true });
    expect(events.at(-1)).toMatchObject({ type: 'error', message: 'AGY 工具操作未获批准。' });
    const requests = await transcript(fake);
    expect(requests.find((r) => r.result)?.result).toEqual({
      outcome: { outcome: 'selected', optionId: 'no-once' },
    });
  });

  it('accepts a one-time approval only for its outstanding request', async () => {
    const fake = await fakeAgy('permission');
    const run = start(fake, { agyApprovalMode: 'ask', interactiveToolApproval: true });
    expect(run.respondToToolApproval?.('not-a-request', true)).toBe(false);
    const events = await collect(run, (event) => {
      if (event.type !== 'tool_approval') return;
      expect(event.description).toContain('printf ACP_TEST');
      expect(run.respondToToolApproval?.(event.id, true)).toBe(true);
      expect(run.respondToToolApproval?.(event.id, true)).toBe(false);
    });
    expect(events).toContainEqual({ type: 'tool_result', id: 'tool1', output: 'tool ran', isError: false });
    expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'normal' });
  });

  it('cancels an active turn and its pending approval before closing the subprocess', async () => {
    const fake = await fakeAgy('cancel');
    const run = start(fake, { agyApprovalMode: 'ask', interactiveToolApproval: true });
    const events = await collect(run, (event) => {
      if (event.type !== 'tool_approval') return;
      void run.stop();
      expect(run.respondToToolApproval?.(event.id, true)).toBe(false);
    });
    expect(events.at(-1)).toMatchObject({ type: 'done', terminationReason: 'interrupted' });
    const requests = await transcript(fake);
    expect(requests.find((r) => r.result)?.result).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(requests.find((r) => r.method === 'session/cancel')).toMatchObject({
      params: { sessionId: 'agy-conversation' },
    });
  });

  it('rejects restricted access before spawning AGY', async () => {
    const fake = await fakeAgy();
    for (const sandbox of ['read-only', 'workspace-write'] as const) {
      expect(() => start(fake, { sandbox })).toThrow('只支持 full');
    }
    await expect(readFile(fake.receipt)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('stops before submitting a prompt to ACP without native system instructions', async () => {
    const fake = await fakeAgy('no-system-append');
    const events = await collect(start(fake));
    expect(events.at(-1)).toMatchObject({
      type: 'error', message: expect.stringContaining('缺少追加系统提示词的能力'),
    });
    expect((await transcript(fake)).map((r) => r.method)).toEqual(['initialize']);
  });

  it('does not run the prompt if the selected model was not applied', async () => {
    const fake = await fakeAgy('bad-config');
    const events = await collect(start(fake, { model: 'gemini-4-neon-high' }));
    expect(events).toEqual([
      { type: 'error', message: expect.stringContaining('未接受所选模型'), terminationReason: 'failed' },
    ]);
    expect((await transcript(fake)).some((r) => r.method === 'session/prompt')).toBe(false);
  });

  it('terminates cleanly on malformed JSON without leaking raw output', async () => {
    const fake = await fakeAgy('malformed');
    const events = await collect(start(fake));
    expect(events.at(-1)).toEqual({
      type: 'error', message: 'AGY ACP 输出包含无效 JSON。', terminationReason: 'failed',
    });
  });
});

function start(fake: AgyFixture, opts: Partial<AgentRunOptions> = {}, adapter = new AgyAdapter({ binary: fake.binary })): AgentRun {
  return adapter.run({
    runId: 'test-agy',
    prompt: 'quoted "text"; 中文',
    cwd: fake.dir,
    sandbox: 'danger-full-access',
    stopGraceMs: 200,
    ...opts,
  });
}

async function collect(run: AgentRun, consume?: (evt: AgentEvent) => void): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  try {
    for await (const event of run.events) {
      events.push(event);
      consume?.(event);
    }
    expect(await run.waitForExit(1000)).toBe(true);
    return events;
  } finally {
    await run.stop();
  }
}

async function argv(fake: AgyFixture): Promise<string[]> {
  return JSON.parse(await readFile(fake.receipt + '.argv', 'utf8'));
}

async function transcript(fake: AgyFixture): Promise<Array<Record<string, any>>> {
  return (await readFile(fake.receipt, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
}

async function fakeAgy(scenario = 'normal'): Promise<AgyFixture> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'agy-adapter-test-')));
  cleanups.push(dir);
  const receipt = join(dir, 'rpc.ndjson');
  const script = join(dir, 'fake-agy.mjs');
  await writeFile(script, [
    '#!/usr/bin/env node',
    'import { appendFileSync, writeFileSync } from "node:fs";',
    'import { createInterface } from "node:readline";',
    'const scenario = ' + JSON.stringify(scenario) + ';',
    'const receipt = ' + JSON.stringify(receipt) + ';',
    FAKE_ACP,
  ].join('\n'), { mode: 0o755 });
  if (process.platform !== 'win32') return { dir, binary: script, receipt };
  const binary = join(dir, 'fake-agy.cmd');
  await writeFile(binary, '@echo off\r\n"' + process.execPath + '" "' + script + '" %*\r\n');
  return { dir, binary, receipt };
}

const FAKE_ACP = String.raw`
writeFileSync(receipt + '.argv', JSON.stringify(process.argv.slice(2)));
let sessionId = 'agy-conversation';
let promptId;
const send = (fields) => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...fields}) + '\n');
const result = (id, value) => send({id, result:value});
const update = (data, id = sessionId) => send({method:'session/update', params:{sessionId:id, update:data}});
const text = (value, target) => update({sessionUpdate:'agent_message_chunk', content:{type:'text',text:value}}, target);
createInterface({input:process.stdin, crlfDelay:Infinity}).on('line', (line) => {
  appendFileSync(receipt, line + '\n');
  const message = JSON.parse(line);
  const {id, method, params} = message;
  switch (method) {
    case 'initialize':
      return result(id, {protocolVersion:1,agentCapabilities:{
        promptCapabilities:{image:true},
        _meta:{antigravity:{systemPrompt:{append:scenario !== 'no-system-append'}}}
      }});
    case 'session/resume':
      sessionId = params.sessionId;
      text('replay from disk');
      return result(id, {sessionId, models:{currentModelId:'gemini-4-neon-high'}});
    case 'session/new': return result(id, {sessionId, models:{currentModelId:'gemini-4-neon-high'}});
    case 'session/set_config_option':
      return result(id, {configOptions:[{
        id:params.configId, currentValue:scenario === 'bad-config' ? 'unexpected' : params.value
      }]});
    case 'session/prompt': {
      promptId = id;
      if (scenario === 'malformed') return process.stdout.write('sensitive broken frame\n');
      if (scenario === 'permission' || scenario === 'cancel') {
        update({sessionUpdate:'tool_call',toolCallId:'tool1',title:'Run command',
                rawInput:{command:'printf ACP_TEST'},status:'pending'});
        return send({id,method:'session/request_permission',params:{
          sessionId,toolCall:{toolCallId:'tool1'},
          options:[{optionId:'yes-once',kind:'allow_once'}, {optionId:'no-once',kind:'reject_once'}]
        }});
      }
      text('unsolicited wrong session', 'not-this-session');
      const reply = Buffer.from(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{
        sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'实测🔍'}}
      }}) + '\n');
      const split = reply.indexOf(Buffer.from('实')) + 1;
      process.stdout.write(reply.subarray(0,split));
      process.stdout.write(reply.subarray(split));
      return result(id,{stopReason:'end_turn',usage:{inputTokens:8,outputTokens:3,cachedInputTokens:2}});
    }
    case 'session/cancel':
      return result(promptId, {stopReason:'cancelled'});
    case 'session/close': return result(id,{});
    default:
      if (message.result && scenario === 'permission') {
        const allowed = message.result.outcome.optionId === 'yes-once';
        update({sessionUpdate:'tool_call_update',toolCallId:'tool1',status:allowed?'completed':'failed',
                rawOutput:allowed?'tool ran':'tool denied'});
        if (allowed) text('completed');
        return result(promptId,{stopReason:'end_turn'});
      }
  }
});
`;
