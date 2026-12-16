import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import tm from 'vscode-textmate';
import onig from 'vscode-oniguruma';
import { hdlTokens } from '../dist/hdlTokens.js';
import { HdlMacros } from '../dist/hdlMacros.js';

const resolve = createRequire(import.meta.url).resolve;
await onig.loadWASM(await readFile(resolve('vscode-oniguruma/release/onig.wasm')));
const registry = new tm.Registry({
  onigLib: Promise.resolve(onig),
  async loadGrammar(scope) {
    const file = new URL('../syntaxes/' + scope.slice(7) + '.tmLanguage.json', import.meta.url);
    return tm.parseRawGrammar(await readFile(file, 'utf8'), file.pathname);
  },
});

for (const language of ['systemverilog', 'verilog']) {
  const grammar = await registry.loadGrammar('source.' + language);
  const tokenizer = (defines) => {
    const provider = hdlTokens(grammar, tm.INITIAL, defines);
    let state = provider.getInitialState();
    return (line) => {
      const { endState, tokens } = provider.tokenize(line, state);
      state = endState;
      return tokens.map(({ startIndex, scopes }, i) => [
        line.slice(startIndex, tokens[i + 1]?.startIndex).trim(), scopes,
      ]).filter(([name]) => name);
    };
  };
  test(language + ' TextMate scopes separate instance, port, signal, dimensions and constants', () => {
    const tokenize = tokenizer();
    const header = Object.fromEntries(tokenize('module core #(parameter Width=8) (input wire clk);'));
    assert.equal(header.module, 'keyword');
    assert.equal(header.core, 'module');
    assert.equal(header.Width, 'parameter');
    assert.equal(header.input, 'direction');
    assert.equal(header.wire, 'type');
    const call = tokenize('leaf u0(.clk(clk), .data(data));');
    assert.deepEqual(call.filter(([text]) => ['leaf', 'u0', 'clk'].includes(text)),
      [['leaf', 'module'], ['u0', 'instance'], ['clk', 'port'], ['clk', '']]);
    const assign = Object.fromEntries(tokenize("assign q = 8'hxZ & data; // Z"));
    assert.equal(assign['&'], 'operator');
    assert.equal(assign["8'hxZ"], 'number');
    assert.equal(assign.Z, 'comment');
    const system = Object.fromEntries(tokenize('$display("clk", clk);'));
    assert.equal(system.$display, 'func');
    assert.equal(system['"'], 'string');
  });
  test(language + ' workspace defines and per-document conditional branches retain independent state', () => {
    const tokenize = tokenizer(['MODE=0']);
    const disabled = line => assert.deepEqual(tokenize(line), [[line, 'inactive']]);
    const active = () => assert.equal(Object.fromEntries(tokenize('wire q;')).wire, 'type');
    tokenize('/*');
    tokenize('`ifdef OFF');
    tokenize('*/');
    active();
    tokenize('    `ifdef MODE');
    active();
    tokenize('`ifndef MODE');
    disabled('wire hidden;');
    disabled('`define LEAK');
    tokenize('`else');
    active();
    tokenize('`endif');
    tokenize('`else');
    disabled('wire hidden;');
    tokenize('`endif');
    tokenize('`ifdef LEAK');
    disabled('wire hidden;');
    tokenize('`elsif MODE');
    active();
    tokenize('`endif');
    tokenize('`undef MODE');
    tokenize('    `ifdef MODE');
    disabled('wire hidden;');
    tokenize('`endif');
    tokenize('`define LOCAL');
    tokenize('`ifdef LOCAL');
    active();
    tokenize('`endif');
    const standalone = tokenizer();
    standalone('`ifdef MODE');
    assert.equal(Object.fromEntries(standalone('wire q;')).wire, 'type');
    const other = tokenizer([]);
    other('`ifdef LOCAL');
    assert.deepEqual(other('wire x;'), [['wire x;', 'inactive']]);
  });
  test(language + ' retries an interrupted header from its original TextMate state', () => {
    let calls = 0;
    const provider = hdlTokens({
      tokenizeLine(line, stack, limit) {
        assert.ok(limit > 0);
        assert.equal(stack, tm.INITIAL);
        if (++calls === 1) return { ...grammar.tokenizeLine('/*', stack), stoppedEarly: true };
        return grammar.tokenizeLine(line, stack, limit);
      },
    }, tm.INITIAL);
    const line = 'module core #(parameter Width=8) (input wire clk);';
    const { tokens } = provider.tokenize(line, provider.getInitialState());
    assert.equal(calls, 2);
    assert.equal(tokens.find(t => t.startIndex === line.indexOf('Width'))?.scopes, 'parameter');
  });
  test(language + ' bounds retries and discards partial tokens and state on timeout', () => {
    let calls = 0;
    const provider = hdlTokens({
      tokenizeLine(line, stack, limit) {
        assert.ok(limit > 0);
        assert.ok(++calls <= 2);
        return { ...grammar.tokenizeLine('/*', stack), stoppedEarly: true };
      },
    }, tm.INITIAL);
    const state = provider.getInitialState();
    for (const [line, expected] of [['/* comment */', 2], ['x'.repeat(4096), 1]]) {
      calls = 0;
      const { tokens, endState } = provider.tokenize(line, state);
      assert.equal(calls, expected);
      assert.equal(endState, state);
      assert.deepEqual(tokens, [{ startIndex: 0, scopes: '' }]);
    }
  });
}

test('generated macro headers retain independent snapshots without copying the whole table', () => {
  const snapshots = [new HdlMacros()];
  const key = i => 'REG_' + String(i).padStart(5, '0');
  for (let i = 0; i < 4000; i++) snapshots.push(snapshots.at(-1).set(key(i), true));
  const nodes = new Set();
  function count(node) {
    if (!node || nodes.has(node)) return;
    nodes.add(node);
    count(node.left);
    count(node.right);
  }
  for (const [i, table] of snapshots.entries()) {
    assert.equal(table.has(key(i)), false);
    if (i) assert.equal(table.has(key(i - 1)), true);
    count(table.root);
  }
  // Every retained snapshot together should cost O(n log n) nodes.
  assert.ok(nodes.size >= 4000 && nodes.size < 4000 * 16);
  const all = snapshots.at(-1);
  const without = all.set(key(1000), false);
  assert.equal(without.has(key(1000)), false);
  assert.equal(all.has(key(1000)), true);
  assert.equal(without.set(key(1000), false), without);
  assert.equal(without.set(key(1000), true).has(key(1000)), true);
  for (let i = 0; i < 4000; i++) assert.equal(all.has(key(i)), true);
});

test('a slow cold scan gets one bounded retry per grammar across documents', () => {
  const limits = [];
  const grammar = {
    tokenizeLine(line, stack, limit) {
      limits.push(limit);
      assert.equal(stack, tm.INITIAL);
      // Model a 90 ms compilation without sleeping or relying on runner speed.
      if (limit < 90) return { tokens: [], stoppedEarly: true, ruleStack: null };
      return {
        tokens: [{ startIndex: 0, endIndex: 6, scopes: ['keyword.control'] }],
        stoppedEarly: false, ruleStack: stack,
      };
    },
  };
  const tokenize = line => {
    const provider = hdlTokens(grammar, tm.INITIAL);
    return provider.tokenize(line, provider.getInitialState()).tokens;
  };
  tokenize('x'.repeat(4096));
  assert.deepEqual(limits.splice(0), [30]);
  assert.equal(tokenize('module core;')[0].scopes, 'keyword');
  assert.equal(limits.length, 2);
  assert.equal(limits[0], 30);
  assert.ok(limits[1] >= 90 && limits[1] <= 250);
  limits.length = 0;
  assert.deepEqual(tokenize('module other;'), [{ startIndex: 0, scopes: '' }]);
  assert.deepEqual(limits, [30, 30]);
});
