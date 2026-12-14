import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkbenchKernel, InMemoryHostTransport } from '../dist/index.js';

test('activity records daemon output, LSP messages, filelist locations and thrown failures without request data', async t => {
  const transport = new InMemoryHostTransport();
  const ctx = await createWorkbenchKernel({ transport });
  t.after(() => ctx.fiber.dispose());
  let changes = 0;
  ctx.on('activity/changed', () => { changes++; });
  ctx.workspace.setActiveSnapshot({
    snapshotId: 'one', rootDir: '/demo', targetName: 'lint', sourceFiles: [],
    diagnostics: [{ code: 'path.missing', file: 'design.f', line: 32, message: 'missing entry' }],
  });
  transport.emitNotification('host/daemon.stderr', {
    daemon_id: 'lint', generation: 3, text: 'error: rtl/top.sv:23:7: unexpected token',
  });
  transport.emitNotification('host/daemon.notification', {
    daemon_id: 'lint', method: 'window/showMessage', params: { type: 2, message: 'incomplete' },
  });
  transport.emitNotification('host/daemon.statusChanged', { daemon_id: 'lint', status: 'degraded', generation: 3 });
  ctx.logger('my-plugin').warn('slow load');
  const problem = new Error('backend unavailable');
  transport.handle('host/daemon.request', () => { throw problem; });
  ctx.command.registerCommand({ id: 'demo.run', title: 'Run', handler: () =>
    ctx.transport.request('host/daemon.request', { daemon_id: 'lint', method: 'check', params: { text: 'private-input' } }) });
  await assert.rejects(ctx.command.executeCommand('demo.run'), error => error === problem);
  const entries = ctx.activity.list();
  const file = entries.find(e => e.source === 'Project');
  assert.equal(file.span.file, '/demo/design.f');
  assert.equal(file.span.start_line, 32);
  const stderr = entries.find(e => e.detail?.startsWith('stderr'));
  assert.equal(stderr.level, 'error');
  assert.equal(stderr.span.file, '/demo/rtl/top.sv');
  assert.equal(stderr.span.start_line, 23);
  assert.equal(stderr.span.start_col, 7);
  assert.ok(entries.some(e => e.message === 'incomplete' && e.level === 'warn'));
  assert.ok(entries.some(e => e.source === 'lint' && e.message.includes('degraded')));
  assert.ok(entries.some(e => e.source === 'my-plugin' && e.message.includes('slow load')));
  assert.ok(entries.some(e => e.source === 'lint' && e.message.includes('check')));
  assert.ok(entries.some(e => e.level === 'error' && e.message.includes('demo.run') && e.detail.includes('backend unavailable')));
  assert.doesNotMatch(JSON.stringify(entries), /private-input/);
  assert.ok(changes > 0);
});

test('bounded local history coalesces repeats, redacts details and preserves read state across restarts', async () => {
  let saved = 'invalid JSON';
  const activityStorage = { getItem: () => saved, setItem: (_, text) => { saved = text; } };
  const open = () => createWorkbenchKernel({ transport: new InMemoryHostTransport(), activityStorage });
  const ctx = await open();
  const log = ctx.activity;
  assert.equal(log.list().length, 0);
  for (let i = 0; i < 1010; i++) log.record({ source: 'a', level: 'info', message: String(i) });
  const entry = { source: 'a', level: 'error', message: 'API_TOKEN=fixture', detail: 'Bearer fixture' };
  log.record(entry);
  log.record(entry);
  assert.equal(log.list().length, 1000);
  assert.equal(log.list().at(-1).count, 2);
  assert.equal(log.list().at(-1).unread, true);
  log.markRead(log.list().at(-1).id);
  log.record({ source: 'b', level: 'warn', message: 'waiting' });
  await ctx.fiber.dispose();
  assert.doesNotMatch(saved, /fixture/);
  const reopened = await open();
  const entries = reopened.activity.list();
  assert.equal(entries.length, 1000);
  assert.equal(entries.at(-2).unread, false);
  assert.equal(entries.at(-1).unread, true);
  reopened.activity.markRead();
  assert.ok(reopened.activity.list().every(e => !e.unread));
  reopened.activity.clear();
  assert.equal(saved, '[]');
  await reopened.fiber.dispose();
});
