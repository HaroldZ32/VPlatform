import type { IGrammar, IToken, StateStack } from 'vscode-textmate';
import { SV_KEYWORDS, SV_TYPES } from './syntaxHighlight.js';

interface Branch {
  readonly parent?: Branch;
  readonly active: boolean;
  readonly taken: boolean;
}

// Monaco retains end states for incremental re-tokenization. Never mutate a set or
// branch shared by previous lines or another editor with the same language.
class HdlState {
  constructor(
    readonly stack: StateStack,
    readonly macros?: ReadonlySet<string>,
    readonly branch?: Branch,
    readonly suspended?: StateStack,
    readonly continuation = false,
  ) {}
  clone() { return this; }
  equals(other: unknown) {
    return other instanceof HdlState && this.stack.equals(other.stack) &&
      this.macros === other.macros && this.branch === other.branch &&
      this.suspended === other.suspended && this.continuation === other.continuation;
  }
}

function classify({ scopes, startIndex, endIndex }: IToken, line: string): string {
  const scope = scopes.at(-1) ?? '';
  if (scopes.some(s => s.startsWith('comment.'))) return 'comment';
  // SV grammar splits directives into the backtick and a string.regexp token.
  const name = line.slice(startIndex, endIndex).trim();
  if (!name) return '';
  if (scopes.some(s => s.startsWith('string.quoted.'))) return 'string';
  if (/preprocessor|directive|string\.regexp/.test(scope) || name.startsWith('\x60')) return 'preproc';
  if (/^(input|output|inout|ref)$/.test(name)) return 'direction';
  if (SV_TYPES.has(name)) return 'type';
  if (/operator/.test(scope) || /^[?:@#]$/.test(name)) return 'operator';
  if (scope.startsWith('keyword') || SV_KEYWORDS.has(name)) return 'keyword';
  if (/entity\.name\.type|module\.reference|support\.type\.scope/.test(scope)) return 'module';
  if (/variable\.other\.module|module\.identifier/.test(scope)) return 'instance';
  if (/support\.function\.port/.test(scope) || line[startIndex - 1] === '.') {
    return scopes.some(s => s.startsWith('meta.parameters.')) ? 'parameter' : 'port';
  }
  if (/^(entity\.name|support)\.(function|task)/.test(scope)) return 'func';
  if (/storage|support\.type/.test(scope)) return 'type';
  if (/constant\.numeric/.test(scope)) {
    // In the Verilog grammar standalone identifiers x and z are tagged as logic literals.
    if (/^[xXzZ]$/.test(name) && line[startIndex - 1] !== "'") return '';
    return 'number';
  }
  if (/constant\.other\.net|constant\.language/.test(scope)) return 'parameter';
  if (/^[a-zA-Z_$]/.test(name)) {
    if (line[startIndex - 1] === "'" && /^[sS]?[bBoOdDhH][\da-fA-FxXzZ_?]+$/.test(name)) return 'number';
    if (/^[A-Z][A-Z_\d]+$/.test(name)) return 'parameter';
    if (/^\s*=/.test(line.slice(endIndex)) && /\b(?:localparam|parameter)\b[^;]*$/.test(line.slice(0, startIndex))) {
      return 'parameter';
    }
    if (/^\s*\(/.test(line.slice(endIndex))) return 'func';
  }
  return '';
}

const lineBudgetMs = 30;
const startupRetryMs = 250;
const usedStartupRetry = new WeakSet<IGrammar>();

export function hdlTokens(grammar: IGrammar, initial: StateStack, defines?: readonly string[]) {
  const macros = defines && new Set(defines.map(d => d.split('=', 1)[0]!.trim()));
  return {
    getInitialState: () => new HdlState(initial, macros),
    tokenize(line: string, state: HdlState) {
      let result = grammar.tokenizeLine(line, state.stack, lineBudgetMs);
      if (result.stoppedEarly && line.length <= 1024) {
        // TextMate measures wall time. Lazy Oniguruma compilation can span
        // multiple slices on a busy CPU. Share one longer retry across all
        // documents using this grammar, always from the incoming stack.
        const budget = usedStartupRetry.has(grammar) ? lineBudgetMs : startupRetryMs;
        usedStartupRetry.add(grammar);
        result = grammar.tokenizeLine(line, state.stack, budget);
      }
      if (result.stoppedEarly) {
        // Don't let a truncated comment or directive change subsequent lines.
        const scopes = state.branch?.active === false ? 'inactive' : '';
        return { tokens: [{ startIndex: 0, scopes }], endState: state };
      }
      const tokens = result.tokens.map(t => ({
        startIndex: t.startIndex, scopes: classify(t, line),
      }));
      let { branch, macros, suspended } = state;
      let stack = result.ruleStack;
      const directive = !state.continuation && /^\s*\x60(ifdef|ifndef|elsif|else|endif|define|undef|undefineall)\b(?:\s+([\w$]+))?/.exec(line);
      const condition = directive && tokens.find(t => t.scopes)?.scopes === 'preproc'
        ? directive[1] : undefined;
      const name = directive && directive[2];
      if (condition && name) {
        // In .v files the macro name following a directive is an ordinary identifier.
        const target = tokens.find(t => t.startIndex === directive[0].length - name.length);
        if (target) target.scopes = 'preproc';
      }
      if (macros) {
        const inactive = branch?.active === false;
        if (condition === 'ifdef' || condition === 'ifndef') {
          const taken = !!name && macros.has(name) === (condition === 'ifdef');
          branch = { parent: branch, active: !inactive && taken, taken };
        } else if (branch && (condition === 'elsif' || condition === 'else')) {
          const taken = !branch.taken && (condition === 'else' || (!!name && macros.has(name)));
          branch = { parent: branch.parent, active: branch.parent?.active !== false && taken, taken: branch.taken || taken };
        } else if (condition === 'endif') {
          branch = branch?.parent;
        } else if (inactive) {
          tokens.splice(0, tokens.length, { startIndex: 0, scopes: 'inactive' });
        } else if (condition === 'undefineall') {
          macros = new Set();
        } else if (name && (condition === 'define' || condition === 'undef')) {
          const updated = new Set(macros);
          if (condition === 'define') updated.add(name);
          else updated.delete(name);
          macros = updated;
        }
        // Malformed or incomplete syntax in excluded code must not leak out.
        if (!inactive && branch?.active === false) suspended = state.stack;
        if (inactive && branch?.active !== false && suspended) {
          stack = suspended;
          suspended = undefined;
        }
      }
      const continuation = (state.continuation || condition === 'define') && line.endsWith('\\');
      return { tokens, endState: new HdlState(stack, macros, branch, suspended, continuation) };
    },
  };
}
