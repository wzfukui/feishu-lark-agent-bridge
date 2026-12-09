import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { SpawnedProcessByStdio } from '../../platform/spawn';

export type AcpChild = SpawnedProcessByStdio<Writable, Readable, Readable>;
export type AcpObject = Record<string, unknown>;
type RpcId = number | string;

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

const MAX_RPC_LINE_LENGTH = 8 * 1024 * 1024;

export class AcpError extends Error {
  readonly needsAuthentication: boolean;

  constructor(readonly method: string, data: unknown) {
    const raw = objectValue(data);
    const message = typeof raw?.message === 'string' ? raw.message : '';
    const needsAuthentication = /authentication required|not authenticated|not signed in/i.test(message);
    super(
      needsAuthentication
        ? 'AGY 尚未登录，请在运行 bridge 的机器和用户下执行 agy acp --login。'
        : 'AGY ACP ' + method + ' 请求失败' +
          (typeof raw?.code === 'number' ? '（' + raw.code + '）' : '') + '。',
    );
    this.needsAuthentication = needsAuthentication;
  }
}

export class AcpConnection {
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private failure?: Error;
  readonly exited: Promise<void>;
  closed = false;

  constructor(
    private readonly child: AcpChild,
    private readonly onUpdate: (params: AcpObject) => void,
    private readonly onPermission: (id: RpcId, params: AcpObject) => void,
  ) {
    this.exited = new Promise<void>((resolve) => {
      child.once('close', () => {
        this.closed = true;
        this.fail(new Error('AGY ACP 进程已退出。'));
        resolve();
      });
    });
    child.once('error', () => this.fail(new Error('无法启动 AGY ACP，请检查 agy 的安装与执行路径。')));
    child.stdin.on('error', () => this.fail(new Error('AGY ACP 输入管道已断开。')));
    child.stdout.on('error', () => this.fail(new Error('AGY ACP 输出管道已断开。')));
    child.stderr.resume();
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('error', () => this.fail(new Error('AGY ACP 无法读取输出。')));
    lines.on('line', (line) => {
      try {
        this.receive(line);
      } catch (err) {
        this.fail(err instanceof Error ? err : new Error('AGY ACP 消息处理失败。'));
      }
    });
  }

  request(method: string, params: AcpObject, timeoutMs?: number): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('AGY ACP ' + method + ' 请求超时。'));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: AcpObject): void {
    this.send({ method, params });
  }

  respond(id: RpcId, result: AcpObject): void {
    this.send({ id, result });
  }

  end(): void {
    this.child.stdin.end();
  }

  signal(signal: NodeJS.Signals): void {
    if (this.closed) return;
    const pid = this.child.pid;
    if (process.platform !== 'win32' && pid) {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        // A spawn failure may leave no process group.
      }
    }
    this.child.kill(signal);
  }

  private send(message: AcpObject): void {
    if (this.failure || this.child.stdin.destroyed) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  private receive(line: string): void {
    if (this.failure || !line.trim()) return;
    if (line.length > MAX_RPC_LINE_LENGTH) throw new Error('AGY ACP 消息超出长度限制。');
    let data: unknown;
    try {
      data = JSON.parse(line);
    } catch {
      throw new Error('AGY ACP 输出包含无效 JSON。');
    }
    const msg = objectValue(data);
    if (!msg || msg.jsonrpc !== '2.0') throw new Error('AGY ACP 返回了无效的 RPC 消息。');
    const id = msg.id;
    const params = objectValue(msg.params) ?? {};
    if (typeof msg.method === 'string') {
      if (typeof id === 'string' || typeof id === 'number') {
        if (msg.method === 'session/request_permission') {
          this.onPermission(id, params);
        } else {
          this.send({ id, error: { code: -32601, message: 'Method not supported by the bridge' } });
        }
      } else if (msg.method === 'session/update') {
        this.onUpdate(params);
      }
      return;
    }
    if (typeof id !== 'number') return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if ('error' in msg) pending.reject(new AcpError(pending.method, msg.error));
    else if ('result' in msg) pending.resolve(msg.result);
    else pending.reject(new Error('AGY ACP 返回了不完整的 RPC 响应。'));
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

export function objectValue(value: unknown): AcpObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as AcpObject
    : undefined;
}
