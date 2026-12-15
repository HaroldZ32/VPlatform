/**
 * Lightweight, zero-dependency, HTML-safe HDL & EDA syntax highlighter for VEdit.
 *
 * Supports SystemVerilog/Verilog, VHDL-2008, Tcl/SDC/SGDC, Filelists (.f), Scala,
 * Python, TOML, and JSON. Colors are driven entirely via CSS custom properties
 * (`--vp-syn-*`) so all 6 VEdit light/dark themes maintain WCAG-verified contrast.
 */

export const MAX_HIGHLIGHT_CHARS = 150_000;

const SV_COMMENT_OR_STRING = String.raw`/\*[\s\S]*?\*/|//[^\n]*|"(?:\\.|[^"\\])*"`;
const SV_PATTERN = new RegExp(
  `${SV_COMMENT_OR_STRING}|` +
    String.raw`\x60[A-Za-z_]\w*|\$[A-Za-z_]\w*|\b\d*'[sS]?[bBoOdDhH][0-9a-fA-FxXzZ_?]+\b|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b`,
  'g',
);

export function splitHighlightBlocks(source: string, plain: boolean): readonly string[] {
  // Newlines matched independently of comments and strings are safe restart points for SV.
  const breaks = plain ? /\n/g : new RegExp(`${SV_COMMENT_OR_STRING}|\\n`, 'g');
  const blocks: string[] = [];
  let start = 0;
  let lines = 0;
  for (const match of source.matchAll(breaks)) {
    if (match[0] !== '\n' || ++lines < 32) continue;
    const end = match.index + 1;
    blocks.push(source.slice(start, end));
    start = end;
    lines = 0;
  }
  blocks.push(source.slice(start));
  return blocks;
}

export const SV_KEYWORDS: ReadonlySet<string> = new Set([
  'module', 'endmodule', 'interface', 'endinterface', 'package', 'endpackage',
  'program', 'endprogram', 'class', 'endclass', 'function', 'endfunction',
  'task', 'endtask', 'generate', 'endgenerate', 'genvar', 'begin', 'end',
  'always', 'always_ff', 'always_comb', 'always_latch', 'initial', 'final',
  'assign', 'deassign', 'force', 'release', 'if', 'else', 'case', 'casex',
  'casez', 'endcase', 'default', 'unique', 'priority', 'for', 'while', 'do',
  'repeat', 'forever', 'foreach', 'break', 'continue', 'return', 'posedge',
  'negedge', 'edge', 'or', 'and', 'not', 'parameter', 'localparam', 'defparam',
  'typedef', 'struct', 'union', 'enum', 'packed', 'import', 'export', 'extern',
  'modport', 'clocking', 'endclocking', 'property', 'endproperty', 'sequence',
  'endsequence', 'assert', 'assume', 'cover', 'restrict', 'disable', 'iff',
  'wait', 'fork', 'join', 'join_any', 'join_none', 'automatic', 'static',
  'const', 'var', 'virtual', 'extends', 'implements', 'super', 'this', 'new',
  'null', 'rand', 'randc', 'constraint', 'with', 'inside', 'dist', 'solve',
  'before', 'bind', 'let', 'checker', 'endchecker', 'specify', 'endspecify',
]);

export const SV_TYPES: ReadonlySet<string> = new Set([
  'logic', 'reg', 'wire', 'tri', 'tri0', 'tri1', 'wand', 'wor', 'supply0',
  'supply1', 'bit', 'byte', 'shortint', 'int', 'longint', 'integer', 'time',
  'realtime', 'real', 'shortreal', 'string', 'void', 'chandle', 'event',
  'input', 'output', 'inout', 'ref', 'signed', 'unsigned', 'uwire',
]);

export const VHDL_KEYWORDS: ReadonlySet<string> = new Set([
  'library', 'use', 'entity', 'architecture', 'configuration', 'package',
  'body', 'is', 'of', 'begin', 'end', 'port', 'generic', 'map', 'signal',
  'variable', 'constant', 'shared', 'file', 'alias', 'attribute', 'component',
  'process', 'if', 'then', 'elsif', 'else', 'case', 'when', 'others', 'for',
  'while', 'loop', 'next', 'exit', 'generate', 'with', 'select', 'type',
  'subtype', 'record', 'array', 'range', 'downto', 'to', 'in', 'out', 'inout',
  'buffer', 'linkage', 'function', 'procedure', 'return', 'impure', 'pure',
  'wait', 'until', 'report', 'severity', 'assert', 'null', 'open', 'all',
  'and', 'or', 'nand', 'nor', 'xor', 'xnor', 'not', 'mod', 'rem', 'sll', 'srl',
  'sla', 'sra', 'rol', 'ror', 'rising_edge', 'falling_edge',
]);

export const VHDL_TYPES: ReadonlySet<string> = new Set([
  'std_logic', 'std_logic_vector', 'std_ulogic', 'std_ulogic_vector',
  'unsigned', 'signed', 'bit', 'bit_vector', 'boolean', 'integer', 'natural',
  'positive', 'real', 'time', 'character', 'string',
]);

const TCL_KEYWORDS = new Set([
  'set', 'unset', 'proc', 'if', 'elseif', 'else', 'for', 'foreach', 'while',
  'switch', 'return', 'break', 'continue', 'source', 'puts', 'expr', 'list',
  'lappend', 'lindex', 'llength', 'dict', 'array', 'global', 'variable',
  'namespace', 'eval', 'uplevel', 'catch', 'error', 'create_clock',
  'create_generated_clock', 'set_input_delay', 'set_output_delay',
  'set_false_path', 'set_multicycle_path', 'set_max_delay', 'set_min_delay',
  'set_clock_groups', 'set_clock_uncertainty', 'get_ports', 'get_pins',
  'get_nets', 'get_cells', 'get_clocks', 'current_design', 'clock', 'reset',
  'abstract_port', 'set_case_analysis',
]);

const PYTHON_KEYWORDS = new Set([
  'def', 'class', 'import', 'from', 'as', 'async', 'await', 'if', 'elif',
  'else', 'for', 'while', 'in', 'not', 'and', 'or', 'is', 'return', 'yield',
  'pass', 'break', 'continue', 'try', 'except', 'finally', 'raise', 'with',
  'lambda', 'assert', 'del', 'global', 'nonlocal', 'True', 'False', 'None',
]);

const SCALA_KEYWORDS = new Set([
  'package', 'import', 'class', 'object', 'trait', 'extends', 'with', 'new',
  'val', 'var', 'def', 'type', 'override', 'sealed', 'abstract', 'final',
  'case', 'match', 'if', 'else', 'for', 'yield', 'while', 'do', 'return',
  'try', 'catch', 'finally', 'throw', 'implicit', 'given', 'using', 'lazy',
  'private', 'protected', 'this', 'super', 'true', 'false', 'null',
]);

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function tok(cls: string, text: string): string {
  return `<span class="vp-syn-${cls}">${escapeHtml(text)}</span>`;
}

function highlightCodeWithRegex(
  source: string,
  pattern: RegExp,
  classify: (match: RegExpExecArray) => string | undefined,
): string {
  let out = '';
  let lastIndex = 0;
  pattern.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(source)) !== null) {
    if (m.index > lastIndex) {
      out += escapeHtml(source.slice(lastIndex, m.index));
    }
    const cls = classify(m);
    out += cls ? tok(cls, m[0]) : escapeHtml(m[0]);
    lastIndex = pattern.lastIndex;
    if (m[0].length === 0) {
      pattern.lastIndex += 1;
    }
  }
  if (lastIndex < source.length) {
    out += escapeHtml(source.slice(lastIndex));
  }
  return out;
}

/**
 * Highlights `source` for `languageId` into safe HTML markup suitable for placing inside
 * a `<pre>` element synchronized behind the editor `<textarea>`.
 */
export function highlightSourceToHtml(source: string, languageId: string): string {
  if (!source) return '';
  if (source.length > MAX_HIGHLIGHT_CHARS) {
    return escapeHtml(source);
  }

  const lang = languageId.toLowerCase();

  if (lang === 'systemverilog' || lang === 'verilog') {
    return highlightCodeWithRegex(source, SV_PATTERN, (m) => {
      const t = m[0];
      if (t.startsWith('//') || t.startsWith('/*')) return 'comment';
      if (t.startsWith('"')) return 'string';
      if (t.startsWith('`')) return 'preproc';
      if (t.startsWith('$')) return 'func';
      if (/^\d|^'/.test(t) || t.includes("'")) return 'number';
      if (SV_KEYWORDS.has(t)) return 'keyword';
      if (SV_TYPES.has(t)) return 'type';
      return undefined;
    });
  }

  if (lang === 'vhdl') {
    const re =
      /--[^\n]*|"(?:""|[^"\n])*"|'[^'\n]'|\b\d+(?:#[0-9a-fA-F_]+#|\.\d+)?\b|\b[A-Za-z_]\w*\b/g;
    return highlightCodeWithRegex(source, re, (m) => {
      const t = m[0];
      if (t.startsWith('--')) return 'comment';
      if (t.startsWith('"') || t.startsWith("'")) return 'string';
      if (/^\d/.test(t)) return 'number';
      const low = t.toLowerCase();
      if (VHDL_KEYWORDS.has(low)) return 'keyword';
      if (VHDL_TYPES.has(low)) return 'type';
      return undefined;
    });
  }

  if (lang === 'tcl') {
    const re =
      /#[^\n]*|"(?:\\.|[^"\\])*"|\$\{[^}]+\}|\$[A-Za-z_]\w*|-[A-Za-z_][\w-]*|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b/g;
    return highlightCodeWithRegex(source, re, (m) => {
      const t = m[0];
      if (t.startsWith('#')) return 'comment';
      if (t.startsWith('"')) return 'string';
      if (t.startsWith('$')) return 'preproc';
      if (t.startsWith('-')) return 'type';
      if (/^\d/.test(t)) return 'number';
      if (TCL_KEYWORDS.has(t)) return 'keyword';
      return undefined;
    });
  }

  if (lang === 'filelist') {
    const re =
      /(?:\/\/|#)[^\n]*|\+[A-Za-z_][\w+-]*|\$\{[^}]+\}|\$\([^)]+\)|\$[A-Za-z_]\w*|-[fFyv]\b|[^\s#]+\.(?:svh?|vh?|vhdl?|flist|fl|f)\b/gi;
    return highlightCodeWithRegex(source, re, (m) => {
      const t = m[0];
      if (t.startsWith('//') || t.startsWith('#')) return 'comment';
      if (t.startsWith('+') || t.startsWith('-')) return 'keyword';
      if (t.startsWith('$')) return 'preproc';
      return 'string';
    });
  }

  if (lang === 'python') {
    const re =
      /#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|@[A-Za-z_][\w.]*|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b/g;
    return highlightCodeWithRegex(source, re, (m) => {
      const t = m[0];
      if (t.startsWith('#')) return 'comment';
      if (t.startsWith('"') || t.startsWith("'")) return 'string';
      if (t.startsWith('@')) return 'preproc';
      if (/^\d/.test(t)) return 'number';
      if (PYTHON_KEYWORDS.has(t)) return 'keyword';
      return undefined;
    });
  }

  if (lang === 'scala') {
    const re =
      /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b/g;
    return highlightCodeWithRegex(source, re, (m) => {
      const t = m[0];
      if (t.startsWith('//') || t.startsWith('/*')) return 'comment';
      if (t.startsWith('"')) return 'string';
      if (/^\d/.test(t)) return 'number';
      if (SCALA_KEYWORDS.has(t)) return 'keyword';
      if (/^[A-Z]/.test(t)) return 'type';
      return undefined;
    });
  }

  if (lang === 'toml' || lang === 'json') {
    const re =
      /#[^\n]*|"(?:\\.|[^"\\])*"|'(?:[^'\n])*'|^[ \t]*\[\[?[^\]\n]+\]\]?|\b[\w.-]+(?=\s*=)|\b(?:true|false|null)\b|\b\d+(?:\.\d+)?\b/gm;
    return highlightCodeWithRegex(source, re, (m) => {
      const t = m[0];
      if (t.startsWith('#') && lang === 'toml') return 'comment';
      if (t.startsWith('"') || t.startsWith("'")) return 'string';
      if (t.trimStart().startsWith('[') && lang === 'toml') return 'keyword';
      if (lang === 'toml' && /^\s*=/.test(source.slice(m.index + t.length))) return 'preproc';
      if (t === 'true' || t === 'false' || t === 'null') return 'type';
      if (/^\d/.test(t)) return 'number';
      return undefined;
    });
  }

  return escapeHtml(source);
}
