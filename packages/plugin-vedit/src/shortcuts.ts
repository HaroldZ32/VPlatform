const storageKey = 'vplatform.editor.shortcuts';
const labels = new Map([
  ['Ctrl+f', 'Find'], ['Ctrl+h', 'Replace'], ['Ctrl+s', 'Save'],
  ['Alt+Shift+i', 'Cursors at Line Ends'], ['Alt+Shift+end', 'Select Last Character of Each Line'],
  ['Alt+Shift+f', 'Format Document'], ['f12', 'Go to Definition'], ['Shift+f12', 'Find References'],
  ['f8', 'Next Problem'], ['Shift+f8', 'Previous Problem'],
  ['Alt+arrowleft', 'Go Back'], ['Alt+arrowright', 'Go Forward'],
  ['Alt+\\', 'Inline Completion'], ['Alt+Shift+d', 'Trace Drivers'], ['Alt+Shift+l', 'Trace Loads'],
]);
const reserved = new Set(['Ctrl+Shift+f', 'Ctrl+Shift+m', 'Ctrl+Shift+p', 'Ctrl+p', 'Ctrl+o',
  'Ctrl+Shift+o', 'Ctrl+Shift+i', 'Ctrl+Alt+c', 'Ctrl+z', 'Ctrl+y', 'Ctrl+c', 'Ctrl+v', 'Ctrl+x',
  'Ctrl+a', 'f1', 'f3', 'Shift+f3']);
let overrides: Record<string, string> = {};
try { overrides = JSON.parse(localStorage.getItem(storageKey) ?? '{}') ?? {}; }
catch { /* Preferences are optional. */ }

function assigned(key: string): string {
  return typeof overrides[key] === 'string' ? overrides[key]! : key;
}
function chord(event: KeyboardEvent) {
  return (event.ctrlKey || event.metaKey ? 'Ctrl+' : '') + (event.altKey ? 'Alt+' : '') +
    (event.shiftKey ? 'Shift+' : '') + event.key.toLowerCase();
}
export function boundKey(event: KeyboardEvent) {
  const key = chord(event);
  for (const id of labels.keys()) if (assigned(id) === key) return id;
  return labels.has(key) ? '' : key;
}
export function shortcut(defaultKey: string) {
  const key = assigned(defaultKey);
  return key.replace(/[^+]+$/, k => k.length === 1 || /^f\d+$/.test(k) ? k.toUpperCase() :
    k === 'arrowleft' ? '←' : k === 'arrowright' ? '→' : k === 'end' ? 'End' : k);
}

export function shortcutPanel(host: HTMLElement) {
  const root = document.createElement('div');
  root.className = 'vp-shortcuts';
  host.append(root);
  const hint = document.createElement('p');
  const initial = 'Focus a field and press a new shortcut. Changes apply in VEdit.';
  hint.textContent = initial;
  const status = document.createElement('div');
  status.setAttribute('role', 'status');
  root.append(hint, status);
  function save() {
    try {
      localStorage.setItem(storageKey, JSON.stringify(overrides));
      status.textContent = 'Saved';
    } catch { status.textContent = 'Storage unavailable. Changes apply to this session only.'; }
  }
  for (const [key, name] of labels) {
    const label = document.createElement('label');
    label.textContent = name;
    const input = document.createElement('input');
    input.value = shortcut(key);
    input.readOnly = true;
    const reset = document.createElement('button');
    reset.className = 'vp-btn vp-btn-sm';
    reset.textContent = 'Reset';
    reset.onclick = () => { delete overrides[key]; save(); input.value = shortcut(key); };
    input.onkeydown = event => {
      if (event.key === 'Tab') return;
      event.stopPropagation();
      event.preventDefault();
      if (['Control', 'Alt', 'Shift', 'Meta'].includes(event.key)) return;
      if (!event.ctrlKey && !event.metaKey && !event.altKey && !/^F\d+$/.test(event.key)) {
        status.textContent = 'Use Ctrl, Alt or a function key.';
        return;
      }
      const next = chord(event);
      if (reserved.has(next) || [...labels.keys()].some(id => id !== key && (id === next || assigned(id) === next))) {
        status.textContent = 'This shortcut is already assigned.';
        return;
      }
      overrides[key] = next;
      input.value = shortcut(key);
      save();
    };
    label.append(input);
    root.append(label, reset);
  }
}
