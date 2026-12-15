import assert from 'node:assert/strict';
import test from 'node:test';
import { createSourceSpan1Based } from '@vplatform/contracts';
import { createWorkbenchKernel, InMemoryHostTransport } from '@vplatform/kernel';
import ChipInsight from '@vplatform/plugin-chipinsight';
import Editor from '@vplatform/plugin-vedit';

test('ChipInsight and VEdit share providers, target scope and source positions across tool changes', async t => {
  const transport = new InMemoryHostTransport();
  const file = '/proj/rtl/adder.sv';
  transport.handle('host/fs.readText', () => ({ path: file, uri: 'file://' + file, text: '// 宽度 x\n' }));
  const ctx = await createWorkbenchKernel({ transport });
  t.after(() => ctx.fiber.dispose());
  await ctx.use(Editor);
  await ctx.use(ChipInsight);
  const command = (name, ...args) => ctx.command.executeCommand('chipinsight.' + name, ...args);
  await assert.rejects(command('runAnalysis'), /workspace/);
  const snapshot = { snapshotId: 's1', targetName: 'lint', sourceFiles: [file], rootDir: '/proj' };
  ctx.workspace.setActiveSnapshot(snapshot);
  const provider = id => ({
    id, displayName: id,
    async getDiagnostics({ offset, limit }) {
      const items = [{
        id: 'same', providerId: id, rule_id: 'WIDTH', rule_name: 'Width mismatch', severity: 'Warning',
        tier: 'L1', message: 'Truncated expression', hier_path: 'soc.u_add.x', signal: 'x', ref_tags: [],
        span: createSourceSpan1Based({ file, start_line: 1, start_col: 11, end_line: 1, end_col: 12 }),
      }];
      return { total: 1, revision: 1, items: items.slice(offset, offset + limit) };
    },
  });
  ctx.diagnostics.registerProvider(provider('report'));
  await assert.rejects(command('runAnalysis', 'report'), /No runnable/);
  const calls = [];
  const runAnalysis = async target => calls.push(target.snapshotId);
  const removeA = ctx.diagnostics.registerProvider({ ...provider('a'), runAnalysis });
  ctx.diagnostics.registerProvider({ ...provider('b'), runAnalysis });
  await assert.rejects(command('runAnalysis'), /Select a provider/);
  await command('setFilter', { providerIds: ['a'] });
  const run = await command('runAnalysis');
  assert.deepEqual(calls, ['s1']);
  assert.equal(run.findingsTotal, 1);
  assert.equal(run.visibleRows[0].item.providerId, 'a');
  removeA();
  await new Promise(resolve => setImmediate(resolve));
  const after = await command('getState');
  assert.equal(after.filter.providerIds, undefined);
  assert.equal(after.findingsTotal, 2);
  await ctx.editor.openFile(file);
  ctx.editor.showEditorContextMenu({ x: 0, y: 0 }, { line: 0, character: 6, selectedText: '' });
  const show = ctx.contextMenu.getLastItems().find(i => i.label?.includes('ChipInsight'));
  await show.action();
  const scoped = await command('getState');
  assert.equal(scoped.filter.file, file);
  assert.ok(ctx.layout.listPanels().some(p => p.id === 'vp-chipinsight-review'));
  await command('jumpToFinding', scoped.visibleRows[1].item);
  assert.equal(ctx.editor.getOpenDocuments()[0].activeRange.start.character, 6);
  assert.equal((await command('getState')).selectedFinding.providerId, 'b');
  assert.equal(ctx.hierarchy.getActiveInstance().activeHierPath, 'soc.u_add');

  const gate = Promise.withResolvers();
  ctx.diagnostics.registerProvider({ ...provider('slow'), runAnalysis: () => gate.promise });
  const pending = command('runAnalysis', 'slow');
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(command('runAnalysis', 'b'), /already running/);
  ctx.workspace.setActiveSnapshot({ ...snapshot, snapshotId: 's2' });
  gate.resolve();
  await assert.rejects(pending, /changed/);
  const next = await command('getState');
  assert.equal(next.runningProviderId, undefined);
  assert.equal(next.selectedFinding, undefined);
  assert.equal(next.filter.file, '');
});
