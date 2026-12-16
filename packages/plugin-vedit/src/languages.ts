import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js';
import 'monaco-editor/esm/vs/editor/edcore.main.js';
import 'monaco-editor/esm/vs/basic-languages/python/python.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/tcl/tcl.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/scala/scala.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/yaml/yaml.contribution.js';
import 'monaco-editor/esm/vs/basic-languages/shell/shell.contribution.js';
import * as tm from 'vscode-textmate';
import * as onig from 'vscode-oniguruma';
import { preferences } from './preferences.js';
import { hdlTokens } from './hdlTokens.js';
import { SV_KEYWORDS, SV_TYPES, VHDL_KEYWORDS, VHDL_TYPES } from './syntaxHighlight.js';

export { monaco };
const { languages, editor } = monaco;
const root = document.documentElement;
export const fontSize = () => preferences.fontSize || parseInt(getComputedStyle(root).getPropertyValue('--vp-code-font-size'), 10) || 13;
export const options = (): monaco.editor.IStandaloneEditorConstructionOptions => ({
  automaticLayout: true, minimap: { enabled: false }, scrollBeyondLastLine: false,
  fontSize: fontSize(), fontFamily: getComputedStyle(root).getPropertyValue('--vp-font-mono').trim(),
  smoothScrolling: false, bracketPairColorization: { enabled: true },
  fixedOverflowWidgets: true, wordWrap: 'off', lineNumbersMinChars: 3, theme: 'vedit',
  find: { seedSearchStringFromSelection: 'always', autoFindInSelection: 'never', addExtraSpaceOnTop: false },
});

function palette() {
  const dark = root.dataset.vpDark !== 'false';
  const css = getComputedStyle(root);
  const color = (key: string) => css.getPropertyValue('--vp-' + key).trim();
  editor.defineTheme('vedit', {
    base: dark ? 'vs-dark' : 'vs', inherit: true,
    rules: [
      ...['keyword', 'comment', 'string', 'number', 'type', 'preproc', 'func'].map(token =>
        ({ token, foreground: color('syn-' + token).slice(1) })),
      { token: 'module', foreground: dark ? '4EC9B0' : '14746B', fontStyle: 'bold' },
      { token: 'instance', foreground: dark ? 'DCDCAA' : '735C09' },
      { token: 'direction', foreground: dark ? 'EC96C4' : 'A12C68' },
      { token: 'inactive', foreground: dark ? '778395' : '808590' },
      { token: 'port', foreground: dark ? '9CDCFE' : '075BA0' },
      { token: 'parameter', foreground: dark ? 'C7A7FF' : '774399' },
      { token: 'operator', foreground: dark ? 'C6C9DE' : '505970' },
    ],
    colors: {
      'editor.background': color('surface-alt'), 'editor.foreground': color('text'),
      'editorHoverWidget.background': color('surface'), 'editorHoverWidget.foreground': color('text'),
      'editorHoverWidget.border': color('border-strong'),
      'editor.selectionBackground': color('selection'), 'editorCursor.foreground': color('text'),
      'editorError.foreground': dark ? '#FF5252' : '#D12121',
      'editorWarning.foreground': dark ? '#FFD437' : '#C58C00', 'editorInfo.foreground': color('info'),
      'editor.findMatchBackground': dark ? '#EAB30887' : '#FFAB4099',
      'editor.findMatchHighlightBackground': dark ? '#679AF95A' : '#3687DD40',
    },
  });
  editor.setTheme('vedit');
}

const loaded = new Map<string, tm.IGrammar>();
let workspaceDefines: readonly string[] | undefined;
export function setWorkspaceDefines(defines?: readonly string[]) {
  if (JSON.stringify(defines) === JSON.stringify(workspaceDefines)) return;
  workspaceDefines = defines;
  for (const [id, grammar] of loaded) {
    languages.setTokensProvider(id, hdlTokens(grammar, tm.INITIAL, defines));
  }
}

async function grammars() {
  const wasm = await fetch('./onig.wasm');
  await onig.loadWASM(await wasm.arrayBuffer());
  const registry = new tm.Registry({
    onigLib: Promise.resolve(onig),
    async loadGrammar(scope) {
      if (!/^source\.(systemverilog|verilog)$/.test(scope)) return null;
      const file = './syntaxes/' + scope.slice(7) + '.tmLanguage.json';
      return tm.parseRawGrammar(await (await fetch(file)).text(), file);
    },
  });
  for (const id of ['systemverilog', 'verilog']) {
    const grammar = await registry.loadGrammar('source.' + id);
    if (!grammar) continue;
    loaded.set(id, grammar);
    languages.setTokensProvider(id, hdlTokens(grammar, tm.INITIAL, workspaceDefines));
  }
}

window.MonacoEnvironment = { getWorker: () => new Worker('./editor.worker.js') };
palette();
let theme = root.dataset.vpTheme;
new MutationObserver(() => {
  if (theme !== root.dataset.vpTheme) { theme = root.dataset.vpTheme; palette(); }
  for (const instance of editor.getEditors()) instance.updateOptions({ fontSize: fontSize() });
}).observe(root, { attributes: true, attributeFilter: ['style', 'data-vp-theme'] });

for (const id of ['verilog', 'systemverilog', 'vhdl', 'filelist', 'toml', 'json']) {
  languages.register({ id });
  const sv = id === 'systemverilog' || id === 'verilog';
  languages.setLanguageConfiguration(id, {
    wordPattern: sv ? /[\w$]+/g : undefined,
    folding: sv ? { markers: {
      start: /^\s*(?:module|class|interface|package|function|task|generate|case[xz]?|begin)\b/,
      end: /^\s*end(?:module|class|interface|package|function|task|generate|case)?\b/,
    } } : undefined,
    indentationRules: sv ? {
      increaseIndentPattern: /(?:\bbegin\b(?:\s*:\s*[\w$]+)?|\bgenerate\b|[({])\s*(?:\/\/.*)?$/,
      decreaseIndentPattern: /^\s*(?:end(?:generate|case)?\b|[)}])/,
    } : undefined,
    comments: id === 'vhdl' ? { lineComment: '--' } : id === 'toml' || id === 'filelist'
      ? { lineComment: '#' } : { lineComment: '//', blockComment: ['/*', '*/'] },
    brackets: [['(', ')'], ['[', ']'], ['{', '}']],
    autoClosingPairs: ['()', '[]', '{}', '""'].map(pair => ({ open: pair[0]!, close: pair[1]! })),
  });
  languages.setMonarchTokensProvider(id, {
    ignoreCase: id === 'vhdl',
    keywords: id === 'vhdl' ? [...VHDL_KEYWORDS] : sv ? [...SV_KEYWORDS] : [],
    types: id === 'vhdl' ? [...VHDL_TYPES] : sv ? [...SV_TYPES] : ['true', 'false', 'null'],
    tokenizer: { root: [
      [id === 'vhdl' ? /--.*/ : id === 'toml' ? /#.*/ : id === 'filelist' ? /(?:#|\/\/).*/ : /\/\/.*/, 'comment'],
      [/"(?:[^"\\]|\\.)*"/, 'string'], [/\b\d+(\.\d+)?\b/, 'number'],
      [id === 'filelist' ? /[+-][^\s]+/ : /\x60[\w$]+/, 'preproc'],
      [id === 'filelist' ? /\S+/ : id === 'toml' ? /[\w.-]+(?=\s*=)/ : /'[^'\n]'/, id === 'toml' ? 'port' : 'string'],
      [/[a-zA-Z_][\w$]*/, { cases: { '@keywords': 'keyword', '@types': 'type', '@default': '' } }],
    ] },
  });
}
export const grammarReady = grammars();
