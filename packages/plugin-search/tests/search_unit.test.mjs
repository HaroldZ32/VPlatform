import assert from 'node:assert/strict';
import test from 'node:test';
import { Context, Service } from 'cordis';
import SearchPlugin from '../dist/index.js';

test('SearchPlugin queries host/search, jumps with 1-based UTF-8 byte span, previews/applies replace, and LIFO-disposes', async () => {
  const root = new Context();
  const commands = new Map();
  const panels = new Map();
  const openedSpans = [];
  const rpcCalls = [];

  class MockTransport extends Service {
    constructor(ctx) {
      super(ctx, 'transport');
      this.mode = 'mock';
    }
    async request(method, params) {
      rpcCalls.push({ method, params });
      if (method === 'host/search.query') {
        return {
          total: 1,
          offset: 0,
          hits: [
            {
              path: '/proj/alu.sv',
              relative_path: 'alu.sv',
              line: 1,
              column: 14,
              end_column: 19,
              match_length: 5,
              byte_start_col: 22,
              byte_end_col: 26,
              text: '// 中文注释 wire sig_a;',
            },
          ],
          summary: {
            files_scanned: 1,
            files_matched: 1,
            hit_count: 1,
            skipped_binary: 0,
            skipped_too_large: 0,
            skipped_unreadable: 0,
            truncated: false,
            timed_out: false,
            elapsed_ms: 2,
          },
        };
      }
      if (method === 'host/search.replace') {
        return {
          dry_run: Boolean(params.dry_run),
          preview_id: params.dry_run ? 'preview-1' : null,
          retry_preview_id: null,
          results: params.dry_run ? [] : [{ status: 'modified', path: '/proj/alu.sv', replacements: 1 }],
          files_modified: params.dry_run ? 0 : 1,
          total_replacements: 1,
          previews: [
            {
              path: '/proj/alu.sv',
              relative_path: 'alu.sv',
              match_count: 1,
              sample_before: '// 中文注释 wire sig_a;',
              sample_after: '// 中文注释 wire sig_b;',
            },
          ],
          skipped_unreadable: 0,
          skipped_binary: 0,
          skipped_too_large: 0,
        };
      }
      throw new Error(`unexpected method ${method}`);
    }
    notify() {}
    onNotification() {
      return () => {};
    }
    openBinaryStream() {
      return { write() {}, close() {} };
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

  class MockEditor extends Service {
    constructor(ctx) {
      super(ctx, 'editor');
    }
    async withExternalWrites(paths, write) {
      assert.deepEqual(paths, ['/proj/alu.sv']);
      const { value, modifiedPaths } = await write();
      assert.deepEqual(modifiedPaths, paths);
      return value;
    }
    async openSpan(span) {
      openedSpans.push(span);
    }
  }

  await root.use(MockTransport);
  await root.use(MockLayout);
  await root.use(MockCommand);
  await root.use(MockEditor);

  const fiber = root.use(SearchPlugin, { openPanelOnStart: true });
  await fiber;
  assert.equal(panels.size, 1);

  const res = await root.command.executeCommand('search.query', 'sig_a');
  assert.equal(res.total, 1);
  await root.command.executeCommand('search.openHit', res.hits[0]);
  assert.equal(openedSpans.length, 1);
  assert.equal(openedSpans[0].__coordBrand, 'eda-1based-utf8');
  assert.equal(openedSpans[0].start_col, 22, 'must pass 1-based UTF-8 byte column to VEdit');

  const dry = await root.command.executeCommand('search.replace', {
    query: 'sig_a',
    replacement: 'sig_b',
    dry_run: true,
  });
  assert.equal(dry.files_modified, 0);
  assert.equal(dry.total_replacements, 1);
  const applied = await root.command.executeCommand('search.replace', {
    query: 'sig_a', replacement: 'sig_b', dry_run: false, preview_id: dry.preview_id,
  });
  assert.equal(applied.files_modified, 1);
  assert.equal(rpcCalls.at(-1).params.preview_id, 'preview-1');

  await fiber.dispose();
  assert.equal(panels.size, 0);
  assert.equal(commands.size, 0);
  await root.fiber.dispose();
});
