import assert from 'node:assert/strict';
import test from 'node:test';
import { Context, Service } from 'cordis';
import TerminalPlugin, { stripAnsi } from '../dist/index.js';

test('TerminalPlugin pre-subscribes binary stream, forwards input/resize, strips ANSI, and kills sessions on unmount', async () => {
  const root = new Context();
  const commands = new Map();
  const panels = new Map();
  const streamHandlers = new Map();
  const notifications = new Map();
  const emit = (method, event) => {
    for (const listener of notifications.get(method) ?? []) listener(event);
  };
  const binaryWrites = [];
  const killedIds = [];

  class MockTransport extends Service {
    constructor(ctx) {
      super(ctx, 'transport');
      this.mode = 'mock';
    }
    async request(method, params) {
      if (method === 'host/pty.spawn') {
        const sid = params.stream_id;
        const requested = params.shell ?? 'pty-1';
        const jsonOnly = requested === 'fast-json';
        const event = { pty_id: requested, stream_id: sid };
        if (jsonOnly) {
          emit('host/pty.output', { ...event, data: 'json prompt' });
        } else {
          streamHandlers.get(sid)?.(new TextEncoder().encode('\x1b[32mREADY>\x1b[0m '), 0);
        }
        if (requested !== 'pty-1') emit('host/pty.exit', { ...event, exit_code: 7 });
        return {
          ...event,
          pid: 4321,
          shell: '/bin/sh',
          cols: params.cols,
          rows: params.rows,
          env_mode: 'host-clean',
          output_channel: jsonOnly ? 'jsonrpc' : 'binary',
        };
      }
      if (method === 'host/pty.resize') {
        return { ok: true, cols: params.cols, rows: params.rows };
      }
      if (method === 'host/pty.kill') {
        killedIds.push(params.pty_id);
        return { pty_id: params.pty_id, killed: true };
      }
      throw new Error(`unexpected ${method}`);
    }
    notify() {}
    onNotification(method, handler) {
      const handlers = notifications.get(method) ?? new Set();
      notifications.set(method, handlers);
      handlers.add(handler);
      return () => handlers.delete(handler);
    }
    openBinaryStream(streamId, onChunk) {
      streamHandlers.set(streamId, onChunk);
      return {
        write: (data) => binaryWrites.push({ streamId, text: new TextDecoder().decode(data) }),
        close: () => streamHandlers.delete(streamId),
      };
    }
  }

  class MockLayout extends Service {
    constructor(ctx) {
      super(ctx, 'layout');
    }
    registerPanelComponent() {
      return () => {};
    }
    openPanel(spec) {
      panels.set(spec.id, spec);
      const off = () => panels.delete(spec.id);
      this.ctx.effect(() => off);
      return off;
    }
    closePanel(id) {
      panels.delete(id);
    }
    listPanels() {
      return Array.from(panels.values());
    }
    setVncCrispMode() {}
    isVncCrispMode() {
      return false;
    }
    exportLayoutJson() {
      return {};
    }
    restoreLayoutJson() {}
  }

  class MockCommand extends Service {
    constructor(ctx) {
      super(ctx, 'command');
    }
    registerCommand(cmd) {
      commands.set(cmd.id, cmd);
      const off = () => commands.delete(cmd.id);
      this.ctx.effect(() => off);
      return off;
    }
    async executeCommand(id, ...args) {
      return commands.get(id).handler(...args);
    }
    listCommands() {
      return Array.from(commands.values());
    }
  }

  await root.use(MockTransport);
  await root.use(MockLayout);
  await root.use(MockCommand);

  const fiber = root.use(TerminalPlugin, { openPanelOnStart: true });
  await fiber;

  const info = await root.command.executeCommand('terminal.spawn', { cols: 100, rows: 30 });
  assert.equal(info.env_mode, 'host-clean');
  const rawOut = await root.command.executeCommand('terminal.getOutput', 'pty-1');
  assert.equal(stripAnsi(rawOut), 'READY> ', 'early startup bytes before spawn reply must be captured');

  await root.command.executeCommand('terminal.write', 'pty-1', 'echo hi\n');
  assert.equal(binaryWrites.length, 1);
  assert.equal(binaryWrites[0].text, 'echo hi\n');

  await root.command.executeCommand('terminal.resize', 'pty-1', 120, 40);

  const json = await root.command.executeCommand('terminal.spawn', { shell: 'fast-json' });
  assert.equal(await root.command.executeCommand('terminal.getOutput', json.pty_id), 'json prompt');
  const binary = await root.command.executeCommand('terminal.spawn', { shell: 'fast-binary' });
  const active = async (id) => (await root.command.executeCommand('terminal.listSessions')).find((session) => session.pty_id === id);
  assert.equal((await active(json.pty_id)).exitCode, 7);
  assert.equal((await active(binary.pty_id)).exited, false, 'binary exit waits for stream EOS');
  streamHandlers.get(binary.stream_id)?.(new TextEncoder().encode(' tail'), 1);
  assert.equal((await active(binary.pty_id)).exitCode, 7);
  assert.equal(stripAnsi(await root.command.executeCommand('terminal.getOutput', binary.pty_id)), 'READY>  tail');
  assert.equal(streamHandlers.has(binary.stream_id), false);

  // Unmount kills active PTY sessions cleanly!
  await fiber.dispose();
  assert.deepEqual(killedIds, ['pty-1']);
  assert.equal(panels.size, 0);
  assert.equal(commands.size, 0);
  await root.fiber.dispose();
});
