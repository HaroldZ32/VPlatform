import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import tm from 'vscode-textmate';
import onig from 'vscode-oniguruma';
import { hdlTokens } from '../dist/hdlTokens.js';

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
}
