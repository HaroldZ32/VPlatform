import type { editor } from 'monaco-editor/esm/vs/editor/editor.api.js';

const storageKey = 'vplatform.editor.preferences';
const fields = {
  fontSize: ['Appearance', 'Font size (px, 0 follows workbench)', 0, 0, 72],
  fontLigatures: ['Appearance', 'Font ligatures', false],
  lineNumbers: ['Appearance', 'Line numbers', ['on', 'off', 'relative', 'interval']],
  renderLineHighlight: ['Appearance', 'Highlight current line', ['line', 'all', 'gutter', 'none']],
  renderWhitespace: ['Appearance', 'Show whitespace', ['selection', 'none', 'boundary', 'trailing', 'all']],
  ruler: ['Appearance', 'Column ruler (0 hides it)', 0, 0, 1000],
  minimap: ['Appearance', 'Minimap', false],
  folding: ['Appearance', 'Code folding', true],
  stickyScroll: ['Appearance', 'Sticky scroll', true],
  bracketPairColorization: ['Appearance', 'Color matching brackets', true],
  indentationGuides: ['Appearance', 'Indentation guides', true],
  wordWrap: ['Layout', 'Word wrap', ['off', 'on', 'wordWrapColumn', 'bounded']],
  wordWrapColumn: ['Layout', 'Wrap column', 80, 1, 1000],
  smoothScrolling: ['Layout', 'Smooth scrolling', false],
  scrollBeyondLastLine: ['Layout', 'Scroll beyond last line', false],
  mouseWheelZoom: ['Layout', 'Zoom with Ctrl + mouse wheel', false],
  detectIndentation: ['Indentation', 'Detect indentation from file', true],
  tabSize: ['Indentation', 'Tab width', 4, 1, 16],
  insertSpaces: ['Indentation', 'Insert spaces instead of tabs', true],
  autoIndent: ['Indentation', 'Auto indent', ['full', 'advanced', 'brackets', 'keep', 'none']],
  cursorStyle: ['Editing', 'Cursor style', ['line', 'block', 'underline', 'line-thin', 'block-outline', 'underline-thin']],
  cursorBlinking: ['Editing', 'Cursor blinking', ['blink', 'smooth', 'phase', 'expand', 'solid']],
  autoClosingBrackets: ['Editing', 'Auto-close brackets', ['languageDefined', 'always', 'beforeWhitespace', 'never']],
  autoClosingQuotes: ['Editing', 'Auto-close quotes', ['languageDefined', 'always', 'beforeWhitespace', 'never']],
  autoSurround: ['Editing', 'Surround selection', ['languageDefined', 'quotes', 'brackets', 'never']],
  hover: ['Suggestions', 'Show hover information', true],
  quickSuggestions: ['Suggestions', 'Quick suggestions in code', true],
  suggestOnTriggerCharacters: ['Suggestions', 'Suggest on trigger characters', true],
} as const;

type Key = keyof typeof fields;
type Value<T> = T extends readonly string[] ? T[number] : T extends boolean ? boolean : number;
type Preferences = { [K in Key]: Value<typeof fields[K][2]> };
const keys = Object.keys(fields) as Key[];

export function parsePreferences(raw: unknown): Preferences {
  const input = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  return Object.fromEntries(keys.map(key => {
    const [, , spec, min, max] = fields[key];
    const value = input[key];
    if (typeof spec === 'boolean') return [key, typeof value === 'boolean' ? value : spec];
    if (typeof spec === 'number') {
      return [key, typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max &&
        (key !== 'fontSize' || value >= 6) ? value : spec];
    }
    return [key, spec.find(item => item === value) ?? spec[0]];
  })) as Preferences;
}

function load() {
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved) return parsePreferences(JSON.parse(saved));
    const old = JSON.parse(localStorage.getItem('vplatform.editor.indent') ?? 'null');
    if (old && Number.isInteger(old.tabSize) && old.tabSize >= 1 && old.tabSize <= 16 &&
        typeof old.insertSpaces === 'boolean') {
      return parsePreferences({ detectIndentation: false, tabSize: old.tabSize, insertSpaces: old.insertSpaces });
    }
  } catch { /* Storage is optional. */ }
  return parsePreferences({});
}

export let preferences = load();

export function savePreferences(patch: Partial<Preferences>) {
  preferences = parsePreferences({ ...preferences, ...patch });
  try { localStorage.setItem(storageKey, JSON.stringify(preferences)); return true; }
  catch { return false; }
}

export function applyIndentation(model: Pick<editor.ITextModel, 'detectIndentation' | 'updateOptions'>) {
  const { detectIndentation, tabSize, insertSpaces } = preferences;
  if (detectIndentation) model.detectIndentation(insertSpaces, tabSize);
  else model.updateOptions({ tabSize, indentSize: tabSize, insertSpaces });
}

export function editorOptions(workbenchSize: number): editor.IEditorOptions {
  const { tabSize, insertSpaces, detectIndentation, ruler, minimap, hover, stickyScroll, indentationGuides,
    bracketPairColorization, quickSuggestions, fontSize, ...options } = preferences;
  return {
    ...options, fontSize: fontSize || workbenchSize, rulers: ruler ? [ruler] : [],
    minimap: { enabled: minimap }, hover: { enabled: hover }, stickyScroll: { enabled: stickyScroll },
    bracketPairColorization: { enabled: bracketPairColorization }, guides: { indentation: indentationGuides },
    quickSuggestions: { other: quickSuggestions, comments: false, strings: false },
  };
}

export function mountPreferences(host: HTMLElement, apply: (indentation: boolean) => void, basic = false) {
  const heading = document.createElement('strong');
  heading.textContent = 'VEdit · Editor';
  if (basic) heading.textContent += ' · Basic mode only supports manual indentation';
  const tools = document.createElement('div');
  tools.className = 'vp-editor-pref-tools';
  const search = document.createElement('input');
  search.className = 'vp-modal-input';
  search.type = 'search';
  search.placeholder = 'Filter editor settings…';
  search.ariaLabel = 'Filter editor settings';
  const reset = document.createElement('button');
  reset.className = 'vp-btn';
  reset.textContent = 'Reset editor defaults';
  const status = document.createElement('div');
  status.setAttribute('role', 'status');
  status.textContent = 'Changes apply immediately. With detection on, tab width and spaces are fallbacks.';
  const list = document.createElement('div');
  tools.append(search, reset);
  host.append(heading, tools, status, list);

  function change(patch: Partial<Preferences>, indentation: boolean) {
    const saved = savePreferences(patch);
    apply(indentation);
    status.textContent = saved ? 'Saved' : 'Storage unavailable. Changes apply to this session only.';
  }

  function render() {
    list.replaceChildren();
    let group: HTMLFieldSetElement | undefined;
    const filter = search.value.trim().toLowerCase();
    for (const key of keys) {
      const [section, label, spec, min, max] = fields[key];
      if (![key, label, section].some(text => text.toLowerCase().includes(filter))) continue;
      if (group?.name !== section) {
        group = document.createElement('fieldset');
        group.className = 'vp-editor-preferences';
        group.name = section;
        const title = document.createElement('legend');
        title.textContent = section;
        group.append(title);
        list.append(group);
      }
      const row = document.createElement('label');
      row.textContent = label;
      const value = preferences[key];
      let control: HTMLInputElement | HTMLSelectElement;
      if (typeof spec === 'boolean' || typeof spec === 'number') {
        const input = document.createElement('input');
        if (typeof spec === 'boolean') {
          input.type = 'checkbox';
          input.checked = Boolean(value);
        } else {
          input.type = 'number';
          input.min = String(min);
          input.max = String(max);
          input.required = true;
          input.value = String(value);
        }
        control = input;
      } else {
        const select = document.createElement('select');
        for (const option of spec) select.add(new Option(option, option, false, value === option));
        control = select;
      }
      control.name = key;
      control.onchange = () => {
        const next = control instanceof HTMLSelectElement ? control.value :
          control.type === 'checkbox' ? control.checked : control.valueAsNumber;
        if (parsePreferences({ [key]: next })[key] !== next) {
          status.textContent = key === 'fontSize' ? 'Use 0 or 6–72 px.' : 'Use a whole number from ' + min + ' to ' + max + '.';
          control.value = String(preferences[key]);
          return;
        }
        change({ [key]: next }, section === 'Indentation' && key !== 'autoIndent');
      };
      row.append(control);
      group.append(row);
    }
    if (!group) list.textContent = 'No matching editor settings.';
  }
  search.oninput = render;
  reset.onclick = () => {
    if (!window.confirm('Reset all editor settings? Keyboard shortcuts will be kept.')) return;
    change(parsePreferences({}), true);
    render();
  };
  render();
}
