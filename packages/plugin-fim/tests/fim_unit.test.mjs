import assert from 'node:assert/strict';
import test from 'node:test';
import { Context, Service } from 'cordis';
import FimPlugin from '../dist/index.js';

test('FimPlugin defaults off, cancels stale generations on concurrent typing, accepts ghost text, and never stores api_key', async () => {
  const root = new Context();
  const commands = new Map();
  let docText = 'assign y\nendmodule\n';
  const pendingResolvers = [];
  let version = 1;

  class MockTransport extends Service {
    constructor(ctx) {
      super(ctx, 'transport');
      this.mode = 'mock';
    }
    async request(method, params) {
      if (method === 'host/fim.configure') {
        return {
          enabled: Boolean(params.enabled),
          available: Boolean(params.enabled),
          protocol: params.protocol ?? 'open_ai',
          endpoint: params.endpoint ?? '',
          model: params.model ?? '',
          timeout_ms: 5000,
          max_tokens: 64,
          api_key_configured: Boolean(params.api_key),
          reason: params.enabled ? null : 'FIM disabled',
        };
      }
      if (method === 'host/fim.complete') {
        return new Promise((resolve) => {
          pendingResolvers.push({ params, resolve });
        });
      }
      throw new Error(`unexpected ${method}`);
    }
    notify() {}
    onNotification() {
      return () => {};
    }
    openBinaryStream() {
      return { write() {}, close() {} };
    }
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

  class MockEditor extends Service {
    constructor(ctx) {
      super(ctx, 'editor');
    }
    getDocumentText() {
      return docText;
    }
    getDocumentState() {
      return { documentId: 1, version };
    }
    updateBuffer(_uri, next) {
      docText = next;
      version += 1;
      this.ctx[Context.root].emit('editor/bufferDirty', {
        uri: 'file:///proj/alu.sv',
        languageId: 'systemverilog',
        version: 2,
        isDirty: true,
      });
    }
  }

  await root.use(MockTransport);
  await root.use(MockCommand);
  await root.use(MockEditor);

  const fiber = root.use(FimPlugin);
  await fiber;

  // Default state is disabled.
  let state = await root.command.executeCommand('fim.getState');
  assert.equal(state.status.enabled, false);
  assert.equal((await root.command.executeCommand('fim.complete', 'a', 'b')).ok, false);
  assert.equal(pendingResolvers.length, 0);

  await root.command.executeCommand('fim.configure', {
    enabled: true,
    endpoint: 'http://127.0.0.1:8080',
    model: 'qwen2.5-coder',
    api_key: 'sk-never-store-me',
  });
  state = await root.command.executeCommand('fim.getState');
  assert.equal(state.status.api_key_configured, true);
  assert.ok(!JSON.stringify(state).includes('sk-never-store-me'));

  // Trigger completion 1, then trigger completion 2 before 1 resolves -> 1 must be dropped as stale!
  const p1 = root.command.executeCommand('fim.triggerAtCursor', 'file:///proj/alu.sv', 8);
  const p2 = root.command.executeCommand('fim.triggerAtCursor', 'file:///proj/alu.sv', 8);
  assert.equal(pendingResolvers.length, 2);

  pendingResolvers[0].resolve({ ok: true, completion: ' <= OLD;' });
  pendingResolvers[1].resolve({ ok: true, completion: ' <= a & b;' });

  const r1 = await p1;
  const r2 = await p2;
  assert.equal(r1.stale, true);
  assert.equal(r2.ok, true);
  assert.equal(r2.completion, ' <= a & b;');

  const accepted = await root.command.executeCommand('fim.accept');
  assert.equal(accepted, true);
  assert.equal(docText, 'assign y <= a & b;\nendmodule\n');

  await fiber.dispose();
  assert.equal(commands.size, 0);
  await root.fiber.dispose();
});
