import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from 'cordis';
import plugin from '../dist/index.js';

function setup(readComparison) {
  const calls = [];
  const opened = [];
  const commands = new Map([['editor.compare', { id: 'editor.compare', handler: request => opened.push(request) }]]);
  const command = {
    registerCommand(cmd) { commands.set(cmd.id, cmd); },
    listCommands() { return Array.from(commands.values()); },
    async executeCommand(id, ...args) { return commands.get(id).handler(...args); },
  };
  plugin.apply({
    command,
    [Context.root]: { emit() {} },
    on() {}, effect() {},
    layout: { registerPanelComponent() {} },
    transport: {
      async request(method, params) {
        calls.push({ method, params });
        if (method === 'host/vcs.status') {
          return { backend: 'svn', working_tree: '/project', changes: [] };
        }
        if (method === 'host/vcs.svnCompare') return readComparison(params);
        if (method === 'host/vcs.write') return { outcome: { success: true, stdout: 'resolved' } };
        throw new Error('Unexpected ' + method);
      },
    },
  });
  return { calls, opened, run: command.executeCommand };
}

test('working copy and revision file picker route complete contents to editor.compare', async () => {
  const left = { title: 'BASE', text: 'one\ntwo\n' };
  const right = { title: 'Working copy', text: '1\ntwo\n' };
  const files = ['rtl/a.sv', 'rtl/b.sv'];
  const { run, calls, opened } = setup(params => ({
    files,
    comparison: params.path ? {
      title: params.path, left, right, path: params.from ? undefined : '/project/' + params.path,
    } : null,
  }));
  await run('vcs.diff', 'rtl/a.sv');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].path, '/project/rtl/a.sv');
  assert.equal(opened[0].left.text, left.text);
  assert.equal(opened[0].right.text, right.text);
  assert.equal(opened[0].onResolved, undefined);
  const choices = await run('vcs.compare', 'r12', 'r15');
  assert.deepEqual(choices.files, files);
  assert.equal(opened.length, 1);
  await run('vcs.compare', 'r12', 'r15', undefined, files[1]);
  assert.equal(opened[1].path, undefined);
  assert.deepEqual(calls.at(-1).params, { root: '/project', from: 'r12', to: 'r15', path: files[1] });
});

test('SVN conflict opens incoming/base/local and only resolves the reviewed saved working copy', async () => {
  const version = (title, text) => ({ title, text });
  const initial = {
    title: 'merge', path: '/project/a.sv',
    left: version('Incoming', 'remote'),
    base: version('Base', 'old'),
    right: version('Local', 'mine'),
    workingText: '<<<<<<<',
  };
  let snapshot = initial;
  const { run, opened, calls } = setup(() => ({ files: ['a.sv'], comparison: snapshot }));
  await run('vcs.diff', 'a.sv');
  const [request] = opened;
  assert.equal(request.left.text, 'remote');
  assert.equal(request.base.text, 'old');
  assert.equal(request.right.text, 'mine');
  const writes = () => calls.filter(c => c.method === 'host/vcs.write');
  assert.equal(writes().length, 0);
  await assert.rejects(request.onResolved('result'), /saved file changed/);
  snapshot = { ...initial, workingText: 'result', left: version('Incoming', 'newer') };
  await assert.rejects(request.onResolved('result'), /conflict changed/);
  assert.equal(writes().length, 0);
  snapshot = { ...initial, workingText: 'result' };
  await request.onResolved('result');
  assert.deepEqual(writes().map(c => c.params), [{
    root: '/project', op: 'svn_resolve', paths: ['a.sv'], mode: 'working',
  }]);
});
