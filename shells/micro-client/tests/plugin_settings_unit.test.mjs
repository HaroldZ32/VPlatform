import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import { createWorkbenchKernel, InMemoryHostTransport } from '@vplatform/kernel';
import Fim from '@vplatform/plugin-fim';
import VEdit from '@vplatform/plugin-vedit';

const source = readFileSync(new URL('../web/pluginSettings.ts', import.meta.url), 'utf8');
const { code } = transformSync(source, { loader: 'ts', format: 'esm' });
const { installPluginSettings } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));

test('builtin pages and FIM command use the shared service and unload with their plugins', async t => {
  const ctx = await createWorkbenchKernel({ transport: new InMemoryHostTransport() });
  t.after(() => ctx.fiber.dispose());
  const editor = ctx.use(VEdit);
  await editor;
  const fim = ctx.use(Fim);
  await fim;
  const ids = () => ctx.settings.listPages().map(p => p.id);
  assert.deepEqual(ids(), ['vedit.editor', 'vedit.shortcuts', 'vp-plugin-fim']);
  const events = [];
  ctx.on('settings/open', id => events.push(id));
  await ctx.command.executeCommand('fim.openConfiguration');
  await ctx.command.executeCommand('fim.configure');
  assert.deepEqual(events, ['vp-plugin-fim', 'vp-plugin-fim']);
  await fim.dispose();
  assert.deepEqual(ids(), ['vedit.editor', 'vedit.shortcuts']);
  await editor.dispose();
  assert.deepEqual(ids(), []);
});

test('settings dialog isolates late mounts, guards edits and reacts to plugin removal', async t => {
  const ctx = await createWorkbenchKernel({ transport: new InMemoryHostTransport() });
  class Element {
    children = [];
    dataset = {};
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    querySelectorAll() { return this.children; }
    setAttribute(name, value) { this[name] = value; }
    remove() {}
    showModal() { this.open = true; }
    close() { this.open = false; }
    click() { this.onclick(); }
  }
  globalThis.document = { body: new Element(), createElement: () => new Element() };
  t.after(async () => { delete globalThis.document; await ctx.fiber.dispose(); });
  installPluginSettings(ctx);
  const [dialog] = document.body.children;
  const [, close, nav, content] = dialog.children;
  const pending = Promise.withResolvers();
  let late, current, releases = 0;
  const remove = ctx.settings.registerPage({
    id: 'slow', title: 'Slow', mount(host, page) { late = page; return pending.promise; },
  });
  await ctx.command.executeCommand('workbench.pluginSettings', 'slow');
  const unload = ctx.settings.registerPage({
    id: 'edits', title: 'Edits', mount(host, page) {
      current = page;
      page.canLeave = () => false;
      return () => releases++;
    },
  });
  assert.equal(nav.children.length, 2);
  nav.children[1].click();
  assert.ok(late.signal.aborted);
  pending.resolve(() => releases++);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(releases, 1);
  late.close();
  close.click();
  nav.children[0].click();
  assert.equal(dialog.open, true);
  assert.equal(current.signal.aborted, false);
  remove();
  unload();
  assert.equal(releases, 2);
  assert.ok(current.signal.aborted);
  assert.equal(nav.children.length, 0);
  ctx.settings.registerPage({ id: 'broken', title: 'Broken', async mount() { throw Error('unavailable'); } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(content.children[0].role, 'alert');
  assert.equal(content.children[0].textContent, 'unavailable');
  close.click();
  assert.equal(dialog.open, false);
});
