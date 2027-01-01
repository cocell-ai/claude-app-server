#!/usr/bin/env node
import {
  query,
  listSessions,
  getSessionMessages,
  type SDKUserMessage,
  type PermissionResult,
  type PermissionMode,
  type ElicitationResult,
  type Query,
} from '@anthropic-ai/claude-agent-sdk';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer, connect, type Socket } from 'node:net';
import { mkdirSync, statSync, lstatSync, unlinkSync, chmodSync, realpathSync } from 'node:fs';
import { dirname, join, isAbsolute } from 'node:path';
import { homedir } from 'node:os';

const path = process.env.CLAUDE_APP_SERVER_SOCKET ?? join(homedir(), '.claude-app-server', 'server.sock');
const allowBypass = process.env.CLAUDE_APP_SERVER_ALLOW_BYPASS === '1';
const permissionModes: PermissionMode[] = ['default', 'acceptEdits', 'plan', 'dontAsk', 'auto'];
if (allowBypass) permissionModes.push('bypassPermissions');
const maxBytes = 32 * 1024 * 1024;
type Request = { id?: string | number; method: string; params?: any };
type Event = { jsonrpc: '2.0'; method: 'session/event'; params: Record<string, unknown> };
type Session = {
  id: string;
  readonly pid?: number;
  head?: string;
  cwd: string;
  model?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  fast?: boolean;
  lastActivity: number;
  busy: boolean;
  seq: number;
  bytes: number;
  events: Event[];
  sockets: Set<Socket>;
  requests: Set<string>;
  history: unknown[];
  sentMessages: Set<string>;
  activeMessages: Set<string>;
  pending: Map<string, { permission: object; kind: 'permission' | 'elicitation';
    resolve: (value: any) => void }>;
  push: (message: SDKUserMessage) => void;
  closeInput: () => void;
  query: Query;
};
const sessions = new Map<string, Session>();
const starting = new Map<string, Promise<Session>>();
function send(socket: Socket, value: unknown) {
  if (socket.destroyed) return;
  const data = JSON.stringify(value) + '\n';
  if (socket.writableLength + Buffer.byteLength(data) > maxBytes) socket.destroy();
  else socket.write(data);
}
function publish(session: Session, type: string, data: object) {
  const event: Event = {
    jsonrpc: '2.0',
    method: 'session/event',
    params: { sessionId: session.id, seq: ++session.seq, type, ...data },
  };
  const size = Buffer.byteLength(JSON.stringify(event));
  session.events.push(event);
  session.bytes += size;
  while (session.bytes > maxBytes && session.events.length)
    session.bytes -= Buffer.byteLength(JSON.stringify(session.events.shift()));
  for (const socket of session.sockets) send(socket, event);
}
// Interactive and SDK processes both appear as "interactive", including idle
// writers. Only exclude the child we spawned for this exact session.
const run = promisify(execFile);
async function checkWriter(id: string, pid?: number) {
  let entries: { sessionId?: string; pid?: number }[];
  try {
    const { stdout } = await run(process.env.CLAUDE_CODE_EXECUTABLE || 'claude', ['agents', '--json'], {
      timeout: 4000, killSignal: 'SIGKILL',
    });
    const rows = JSON.parse(stdout);
    if (!Array.isArray(rows) || rows.some(e => !e || typeof e.kind !== 'string' ||
        (e.sessionId !== undefined && typeof e.sessionId !== 'string')))
      throw Error('Invalid Claude session list');
    entries = rows;
  } catch {
    return fail(-32005, 'Cannot check Claude sessions');
  }
  if (entries.some(e => e.sessionId === id && (!pid || e.pid !== pid)))
    fail(-32004, 'Claude session in use');
}

type History = Awaited<ReturnType<typeof getSessionMessages>>;
function head(history: History) {
  return history.findLast(m => m.type === 'user' || m.type === 'assistant')?.uuid;
}

function start(cwd: string, id: string, resume: boolean, history: History, model?: string) {
  let pid: number | undefined;
  let wake: (() => void) | undefined;
  const queue: SDKUserMessage[] = [];
  let closed = false;
  async function* input() {
    while (!closed) {
      if (!queue.length)
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      while (queue.length) yield queue.shift()!;
    }
  }
  const session: Session = {
    id,
    get pid() { return pid; },
    head: head(history),
    cwd,
    history,
    model,
    lastActivity: Date.now(),
    busy: false,
    seq: 0,
    bytes: 0,
    events: [],
    sockets: new Set(),
    requests: new Set(),
    sentMessages: new Set(),
    activeMessages: new Set(),
    pending: new Map(),
    push(message: SDKUserMessage) {
      queue.push(message);
      wake?.();
    },
    closeInput() {
      closed = true;
      wake?.();
    },
    query: query({
      prompt: input(),
      options: {
        cwd,
        includePartialMessages: true,
        spawnClaudeCodeProcess({ command, args, cwd, env, signal }) {
          const child = spawn(command, args, { cwd, env, signal, stdio: 'pipe' });
          pid = child.pid;
          child.stderr.resume();
          return child;
        },
        ...(allowBypass && { allowDangerouslySkipPermissions: true }),
        ...(process.env.CLAUDE_CODE_EXECUTABLE && {
          pathToClaudeCodeExecutable: process.env.CLAUDE_CODE_EXECUTABLE,
        }),
        ...(model && { model }),
        ...(resume ? { resume: id } : { sessionId: id }),
        canUseTool: (toolName, input, options) =>
          new Promise<PermissionResult>((resolve) => {
            const permissionId = randomUUID();
            const permission = { permissionId, toolName, input, toolUseId: options.toolUseID,
              title: options.title, blockedPath: options.blockedPath, decisionReason: options.decisionReason,
              agentId: options.agentID, description: options.description,
              suggestions: options.suppressAlwaysAllowRule || options.autoModeUnchecked ? [] :
                options.suggestions?.filter((item) => item.destination === 'session') };
            session.pending.set(permissionId, { permission, kind: 'permission', resolve });
            publish(session, 'permission', { permission });
            const cancel = () => {
              if (!session.pending.delete(permissionId)) return;
              publish(session, 'permission_end', { permissionId });
              resolve({ behavior: 'deny', message: 'Request cancelled' });
            };
            if (options.signal.aborted) cancel();
            else options.signal.addEventListener('abort', cancel, { once: true });
          }),
        onElicitation: (request, options) =>
          new Promise<ElicitationResult>((resolve) => {
            const permissionId = randomUUID();
            const permission = { permissionId, kind: 'elicitation', request };
            session.pending.set(permissionId, { permission, kind: 'elicitation', resolve });
            publish(session, 'permission', { permission });
            const cancel = () => {
              if (!session.pending.delete(permissionId)) return;
              publish(session, 'permission_end', { permissionId });
              resolve({ action: 'cancel' });
            };
            if (options.signal.aborted) cancel();
            else options.signal.addEventListener('abort', cancel, { once: true });
          }),
      },
    }),
  };
  sessions.set(id, session);
  void (async () => {
    try {
      for await (const message of session.query) {
        if ((message.type === 'assistant' || message.type === 'user') &&
            message.parent_tool_use_id == null && message.uuid)
          session.head = message.uuid;
        if (message.type === 'user' && message.uuid && session.sentMessages.has(message.uuid)) {
          session.sentMessages.delete(message.uuid);
          continue;
        }
        if (message.type === 'result') {
          const messageIds = message.user_message_uuids ?? (message.user_message_uuid ? [message.user_message_uuid] : undefined);
          if (messageIds) {
            for (const uuid of messageIds) {
              session.activeMessages.delete(uuid);
              session.sentMessages.delete(uuid);
            }
          } else {
            session.activeMessages.clear();
            session.sentMessages.clear();
          }
          session.busy = session.activeMessages.size > 0;
          session.lastActivity = Date.now();
        }
        if (message.type === 'system' && message.subtype === 'init') {
          session.model = message.model;
          session.permissionMode = message.permissionMode;
          if (message.fast_mode_state) session.fast = message.fast_mode_state !== 'off';
        }
        if (message.type === 'system' && message.subtype === 'status' && message.permissionMode)
          session.permissionMode = message.permissionMode;
        publish(session, 'message', { message, ...(message.type === 'result' && { busy: session.busy }) });
      }
    } catch (error) {
      session.busy = false;
      publish(session, 'error', { message: error instanceof Error ? error.message : 'Agent failed' });
    } finally {
      if (session.busy) publish(session, 'error', { message: 'Agent ended before the turn finished' });
      session.closeInput();
      if (sessions.get(id) === session) sessions.delete(id);
      for (const pending of session.pending.values())
        pending.resolve(pending.kind === 'elicitation' ? { action: 'cancel' } : { behavior: 'deny', message: 'Session closed' });
      session.pending.clear();
    }
  })();
  return session;
}
function fail(code: number, message: string): never {
  throw Object.assign(new Error(message), { code });
}
function directory(cwd: unknown) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return fail(-32602, 'Expected absolute cwd');
  const resolved = realpathSync(cwd);
  if (!statSync(resolved).isDirectory()) return fail(-32602, 'Expected a directory');
  return resolved;
}
async function handle(socket: Socket, method: string, params: any, requestId?: string | number) {
  if (!params || typeof params !== 'object') return fail(-32602, 'Expected parameters');
  if (method === 'session/status') {
    return { sessions: [...sessions.values()].map(({ id, busy, pending }) => ({
      id, busy, pending: pending.size > 0,
    })) };
  }
  if (method === 'session/list') {
    const cwd = directory(params.cwd);
    const offset = params.cursor === undefined ? 0 : Number(params.cursor);
    if (!Number.isSafeInteger(offset) || offset < 0) return fail(-32602, 'Invalid cursor');
    const entries = await listSessions({ dir: cwd, includeWorktrees: false, offset, limit: 101 });
    return {
      sessions: entries
        .slice(0, 100)
        .map((item) => ({
          sessionId: item.sessionId,
          title: item.customTitle || item.summary,
          updatedAt: new Date(item.lastModified).toISOString(),
        })),
      ...(entries.length > 100 && { nextCursor: String(offset + 100) }),
    };
  }
  if (method === 'session/history') {
    const cwd = directory(params.cwd);
    const active = sessions.get(params.sessionId);
    if (active && active.cwd !== cwd) return fail(-32002, 'Session directory mismatch');
    const running = !!(active?.busy || active?.pending.size);
    if (params.limit !== undefined && running && params.cursor === undefined)
      return { active: true, messages: [] };
    const messages = active && params.full !== true ? active.history :
      await getSessionMessages(params.sessionId, { dir: cwd, includeSystemMessages: true });
    if (params.limit === undefined) return { messages };
    const end = params.cursor === undefined ? messages.length : Number(params.cursor);
    if (!Number.isSafeInteger(end) || end < 0 || end > messages.length ||
        !Number.isSafeInteger(params.limit) || params.limit < 1 || params.limit > 200)
      return fail(-32602, 'Invalid history window');
    // Keep a tool invocation and its result in the same replay batch.
    let start = Math.max(0, end - params.limit);
    while (start > 0) {
      const message: any = messages[start];
      const content = message?.message?.content;
      if (message?.type === 'user' && (!Array.isArray(content) || !content.some((b: any) => b.type === 'tool_result'))) break;
      start--;
    }
    return { messages: messages.slice(start, end), ...(start && { nextCursor: String(start) }) };
  }
  if (method === 'session/start' || method === 'session/resume') {
    const cwd = directory(params.cwd);
    const id = method === 'session/start' ? randomUUID() : params.sessionId;
    if (typeof id !== 'string' || !id) return fail(-32602, 'Invalid session ID');
    const existing = sessions.get(id);
    if (existing) {
      if (existing.cwd !== cwd) return fail(-32002, 'Session directory mismatch');
      // Preserve access to a running turn and its outstanding approvals.
      if (!existing.busy && !existing.pending.size) {
        await checkWriter(id, existing.pid);
        if (sessions.get(id) !== existing) return fail(-32001, 'Session closed');
      }
      return { sessionId: id };
    }
    let pending = starting.get(id);
    if (!pending) {
      pending = (async () => {
        if (method === 'session/resume') {
          const known = await listSessions({ dir: cwd, includeWorktrees: false });
          if (!known.some((item) => item.sessionId === id)) return fail(-32001, 'Session not found');
          await checkWriter(id);
        }
        const history =
          method === 'session/resume'
            ? await getSessionMessages(id, { dir: cwd, includeSystemMessages: true })
            : [];
        return start(cwd, id, method === 'session/resume', history, params.model);
      })();
      starting.set(id, pending);
      void pending.finally(() => starting.delete(id)).catch(() => {});
    }
    const created = await pending;
    if (created.cwd !== cwd) return fail(-32002, 'Session directory mismatch');
    return { sessionId: id };
  }
  if (
    ![
      'session/subscribe',
      'session/send',
      'session/steer',
      'session/interrupt',
      'session/models',
      'session/setModel',
      'session/setEffort',
      'session/setPermissionMode',
      'session/setFastMode',
      'permission/respond',
      'session/close',
    ].includes(method)
  )
    return fail(-32601, 'Unknown method');
  const session = sessions.get(params.sessionId);
  if (!session) return fail(-32001, 'Session not found');
  if (method !== 'session/subscribe' && method !== 'session/models') session.lastActivity = Date.now();
  switch (method) {
    case 'session/subscribe': {
      const after = params.after;
      if (after !== undefined && (!Number.isSafeInteger(after) || after < 0 || after > session.seq))
        return fail(-32602, 'Invalid sequence');
      const firstSeq = Number(session.events[0]?.params.seq ?? session.seq + 1);
      if (after !== undefined && after < firstSeq - 1) return fail(-32003, 'Replay gap');
      // Queue the response and the replay in the same tick so live events cannot overtake either.
      const result = {
        busy: session.busy,
        firstSeq,
        lastSeq: session.seq,
        pending: [...session.pending.values()].map((item) => item.permission),
      };
      send(socket, { jsonrpc: '2.0', id: requestId, result });
      if (after !== undefined) {
        for (const event of session.events) {
          if (Number(event.params.seq) > after) send(socket, event);
          if (socket.destroyed) return;
        }
      }
      session.sockets.add(socket);
      return;
    }
    case 'session/send':
    case 'session/steer': {
      if (typeof params.requestId !== 'string' || !params.requestId || !params.message || params.message.role !== 'user')
        return fail(-32602, 'Invalid message');
      if (session.requests.has(params.requestId)) return { accepted: true };
      if (method === 'session/send' && session.busy) return fail(-32002, 'Session busy');
      await checkWriter(session.id, session.pid);
      // A CLI can finish and exit between two Web prompts. Its transcript
      // then advances even though it no longer appears in the live roster.
      const history = method === 'session/send' && (session.head || session.requests.size)
        ? await getSessionMessages(session.id, { dir: session.cwd })
            .catch(() => fail(-32005, 'Cannot check Claude history'))
        : undefined;
      // Another RPC may have closed the session or submitted this request
      // during the checks. Commit acceptance without any further awaits.
      if (sessions.get(session.id) !== session) return fail(-32001, 'Session closed');
      if (session.requests.has(params.requestId)) return { accepted: true };
      if (method === 'session/send' && session.busy) return fail(-32002, 'Session busy');
      if (method === 'session/steer' && !session.busy) return fail(-32002, 'Session is idle');
      if (history && head(history) !== session.head) return fail(-32006, 'Claude session history changed');
      const uuid = randomUUID();
      session.busy = true;
      session.requests.add(params.requestId);
      session.activeMessages.add(uuid);
      const userMessage: SDKUserMessage = {
        type: 'user',
        message: params.message,
        parent_tool_use_id: null,
        session_id: session.id,
        uuid,
        ...(method === 'session/steer' && { priority: 'now' as const }),
      };
      session.sentMessages.add(uuid);
      publish(session, 'message', { message: userMessage });
      session.push(userMessage);
      return { accepted: true };
    }
    case 'session/interrupt': {
      const receipt = await session.query.interrupt();
      return receipt ?? {};
    }
    case 'session/models': {
      const init = await session.query.initializationResult();
      return { models: await session.query.supportedModels(), currentModel: session.model, effort: session.effort ?? null,
        permissionModes, permissionMode: session.permissionMode ?? 'default',
        fast: session.fast ?? (init.fast_mode_state === 'on'), fastDisabled: !!init.fast_mode_disabled_reason };
    }
    case 'session/setPermissionMode': {
      if (session.busy) return fail(-32002, 'Session busy');
      if (!permissionModes.includes(params.mode)) return fail(-32602, 'Unsupported permission mode');
      const result = await session.query.setPermissionMode(params.mode);
      session.permissionMode = result?.mode ?? params.mode;
      return { mode: session.permissionMode };
    }
    case 'session/setFastMode': {
      if (session.busy) return fail(-32002, 'Session busy');
      const model = (await session.query.supportedModels()).find((m) => m.value === (session.model ?? 'default'));
      if (typeof params.fast !== 'boolean' || (params.fast &&
          (!model?.supportsFastMode || (await session.query.initializationResult()).fast_mode_disabled_reason)))
        return fail(-32602, 'Unsupported fast mode');
      await session.query.applyFlagSettings({ fastMode: params.fast });
      session.fast = params.fast;
      return {};
    }
    case 'session/setEffort': {
      if (session.busy) return fail(-32002, 'Session busy');
      const model = (await session.query.supportedModels()).find((m) => m.value === (session.model ?? 'default'));
      const level = params.effort;
      if (level !== null && (typeof level !== 'string' || !model?.supportedEffortLevels?.some((v) => v === level)))
        return fail(-32602, 'Unsupported reasoning effort');
      await session.query.applyFlagSettings({ effortLevel: params.effort });
      session.effort = level ?? undefined;
      return {};
    }
    case 'session/setModel':
      await session.query.setModel(params.model);
      session.model = params.model;
      return {};
    case 'permission/respond': {
      const pending = session.pending.get(params.permissionId);
      if (!pending) return fail(-32002, 'Permission request unavailable');
      if (!params.result ||
          (pending.kind === 'permission' && !['allow', 'deny'].includes(params.result.behavior)) ||
          (pending.kind === 'elicitation' && !['accept', 'decline', 'cancel'].includes(params.result.action)))
        return fail(-32602, 'Invalid permission result');
      session.pending.delete(params.permissionId);
      pending.resolve(params.result);
      publish(session, 'permission_end', { permissionId: params.permissionId });
      return {};
    }
    case 'session/close':
      if (session.busy || session.pending.size) return fail(-32002, 'Session busy');
      sessions.delete(session.id);
      session.closeInput();
      session.query.close();
      return {};
    default:
      return fail(-32601, 'Unknown method');
  }
}
function serve() {
  if (!isAbsolute(path)) throw Error('Socket path must be absolute');
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const dir = lstatSync(dirname(path));
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077)
    throw Error('Socket directory must be private');
  const connections = new Set<Socket>();
  const server = createServer((socket) => {
    connections.add(socket);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > maxBytes) return socket.destroy();
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        void (async () => {
          let request: Request;
          try {
            request = JSON.parse(line);
          } catch {
            send(socket, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
            return;
          }
          try {
            if (
              !request ||
              typeof request !== 'object' ||
              typeof request.method !== 'string' ||
              (typeof request.id !== 'number' && typeof request.id !== 'string')
            ) {
              send(socket, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
              return;
            }
            const result = await handle(socket, request.method, request.params, request.id);
            if (result !== undefined) send(socket, { jsonrpc: '2.0', id: request.id, result });
          } catch (error) {
            if (request.id !== undefined)
              send(socket, {
                jsonrpc: '2.0',
                id: request.id,
                error: {
                  code:
                    typeof (error as { code?: unknown }).code === 'number'
                      ? (error as { code: number }).code
                      : -32000,
                  message: error instanceof Error ? error.message : 'Request failed',
                },
              });
          }
        })();
      }
    });
    socket.on('close', () => {
      connections.delete(socket);
      for (const session of sessions.values()) {
        session.sockets.delete(socket);
      }
    });
    socket.on('error', () => {});
  });
  const reaper = setInterval(() => {
    for (const session of sessions.values()) {
      if (
        !session.busy &&
        !session.sockets.size &&
        !session.pending.size &&
        Date.now() - session.lastActivity >= 30 * 60_000
      ) {
        session.closeInput();
        session.query.close();
      }
    }
  }, 60_000);
  reaper.unref();
  let retried = false;
  server.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EADDRINUSE' || retried) {
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
    retried = true;
    const original = lstatSync(path, { throwIfNoEntry: false });
    if (!original?.isSocket() || original.uid !== process.getuid?.()) {
      console.error('Socket ownership mismatch');
      process.exitCode = 1;
      return;
    }
    const probe = connect(path);
    probe.once('connect', () => {
      probe.destroy();
      console.error('Claude app server already running');
      process.exitCode = 1;
    });
    probe.once('error', (cause: NodeJS.ErrnoException) => {
      if (cause.code !== 'ECONNREFUSED') {
        console.error(cause.message);
        process.exitCode = 1;
        return;
      }
      try {
        const stat = lstatSync(path);
        if (
          !stat.isSocket() ||
          stat.uid !== process.getuid?.() ||
          stat.ino !== original.ino ||
          stat.dev !== original.dev
        )
          throw Error('Socket ownership mismatch');
        unlinkSync(path);
        server.listen(path);
      } catch (failure) {
        console.error(failure);
        process.exitCode = 1;
      }
    });
  });
  server.on('listening', () => {
    chmodSync(path, 0o600);
    console.error('Claude app server listening');
  });
  server.listen(path);
  const stop = () => {
    clearInterval(reaper);
    for (const session of sessions.values()) {
      session.closeInput();
      session.query.close();
    }
    for (const socket of connections) socket.destroy();
    server.close();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
if (process.argv[2] === 'serve') serve();
else if (process.argv[2] === 'proxy') {
  const socket = connect(path);
  socket.on('error', (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
} else {
  console.error('Expected serve or proxy');
  process.exitCode = 2;
}
