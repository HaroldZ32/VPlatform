import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkbenchKernel, InMemoryHostTransport } from '../dist/index.js';

test('settings registration is unique, lazy, observable and scoped to the owning plugin', async t => {
  const ctx = await createWorkbenchKernel({ transport: new InMemoryHostTransport() });
  t.after(() => ctx.fiber.dispose());
  const changes = [];
  const opened = [];
  ctx.on('settings/pagesChanged', () => changes.push(ctx.settings.listPages().map(p => p.id)));
  ctx.on('settings/open', (id, focus) => opened.push([id, focus]));
  const page = { id: 'demo.editor', title: 'Editor', mount() { assert.fail('must be lazy'); } };
  const plugin = ctx.use({ name: 'demo', inject: ['settings'], apply(ctx) {
    ctx.settings.registerPage(page);
  } });
  await plugin;
  assert.throws(() => ctx.settings.registerPage(page), /already registered/);
  assert.throws(() => ctx.settings.registerPage({ ...page, id: ' ' }), /ID and title/);
  ctx.settings.open();
  ctx.settings.open('demo.editor', 'tabSize');
  assert.deepEqual(opened, [[undefined, undefined], ['demo.editor', 'tabSize']]);
  await plugin.dispose();
  assert.throws(() => ctx.settings.open('demo.editor'), /Unknown settings page/);
  const remove = ctx.settings.registerPage(page);
  remove();
  remove();
  assert.deepEqual(changes, [['demo.editor'], [], ['demo.editor'], []]);
});
