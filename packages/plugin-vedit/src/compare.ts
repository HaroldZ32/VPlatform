import { monaco as m, options } from './languages.js';
import { detectLanguageId } from './languageDetect.js';
import { mergePlan, type MergeBlock } from './merge.js';
import { blockEdit, type Side } from './compareLines.js';
import { compareTwo } from './compareTwo.js';

interface Version { title: string; text: string }
export interface Comparison {
  title: string;
  left: Version;
  right: Version;
  base?: Version;
  workingText?: string;
  path?: string;
  leftPath?: string;
  onResolved?: (text: string) => Promise<void>;
  onChange?: (side: Side, text: string) => void;
}

type Save = (side: Side, text: string) => Promise<void>;
type Choice = 'left' | 'right' | 'both' | 'reverse' | 'base' | 'manual';
type State = { start: number; end: number; decision?: Choice; rejected?: Side; crossed?: boolean };
// Drafts stay in this renderer only. Validate every input on reopen so a later
// conflict for the same file cannot inherit the wrong resolution.
type Draft = { base: string; left: string; right: string; working?: string; text: string; states: State[] };
const drafts = new Map<string, Draft>();
type Pane = 'left' | 'center' | 'right';
const keys: Pane[] = ['left', 'center', 'right'];
function div(css: string) {
  const node = document.createElement('div');
  node.className = css;
  return node;
}
function button(label: string, title: string, handler: () => void) {
  const node = document.createElement('button');
  node.className = 'vp-btn vp-btn-sm';
  node.title = title;
  node.setAttribute('aria-label', title);
  node.textContent = label;
  node.onclick = handler;
  return node;
}

export function mountComparison(host: HTMLElement, req: Comparison, save: Save): () => void {
  const language = detectLanguageId(req.path ?? (req.title.startsWith('Compare · ') ? req.title : req.left.title));
  if (!req.base) return compareTwo(host, req, language, save);
  const base = req.base.text.split(/\r?\n/);
  const plan = mergePlan(req.base.text, req.left.text, req.right.text);
  const eol = (req.workingText ?? req.right.text).includes('\r\n') ? '\r\n' : '\n';
  const original = (b: MergeBlock) => base.slice(b.start, b.end);
  const equal = (a: string[], b: string[]) => a.length === b.length && a.every((line, i) => line === b[i]);
  const changed = (b: MergeBlock, side: Side) => !equal(original(b), b[side]);
  const onlySide = (b: MergeBlock): Side => changed(b, 'left') ? 'left' : 'right';
  let states: State[] = [];
  function initial(auto: boolean) {
    const result: string[] = [];
    let pos = 0;
    states = plan.map(b => {
      while (pos < b.start) result.push(base[pos++]!);
      const start = result.length;
      const decision = auto && !b.conflict ? onlySide(b) : undefined;
      for (const line of decision ? b[decision] : original(b)) result.push(line);
      pos = b.end;
      return { start, end: result.length, decision };
    });
    return result.concat(base.slice(pos)).join(eol);
  }
  const root = div('vp-compare-two');
  const tools = div('vp-compare-tools');
  const status = document.createElement('span');
  const error = div('vp-compare-error');
  const grid = div('vp-merge-grid');
  root.append(tools, error, grid);
  host.replaceChildren(root);
  function pane(key: Pane, title: string, text: string) {
    const header = div('vp-compare-heading');
    const label = document.createElement('strong');
    label.title = title;
    label.textContent = title;
    header.append(label);
    const box = div('vp-compare-code');
    const column = String(1 + keys.indexOf(key) * 2);
    header.style.gridColumn = box.style.gridColumn = column;
    grid.append(header, box);
    const model = m.editor.createModel(text, language);
    if (key === 'center' && eol === '\r\n') model.setEOL(m.editor.EndOfLineSequence.CRLF);
    const editor = m.editor.create(box, {
      ...options(), model, ariaLabel: title, readOnly: key !== 'center', domReadOnly: key !== 'center',
      folding: false, stickyScroll: { enabled: false }, scrollbar: { horizontal: 'visible', vertical: 'visible' },
    });
    return { editor, model, label, zones: [] as string[], marks: editor.createDecorationsCollection() };
  }
  const draft = req.path ? drafts.get(req.path) : undefined;
  const restore = draft && draft.base === req.base.text && draft.left === req.left.text &&
    draft.right === req.right.text && draft.working === req.workingText;
  const initialResult = restore ? draft.text : initial(true);
  if (restore) {
    states = draft.states.map(s => ({ ...s }));
    error.textContent = 'Restored merge from this session.';
  }
  const panes = {
    left: pane('left', req.left.title, req.left.text),
    center: pane('center', 'Result · ' + req.base.title, initialResult),
    right: pane('right', req.right.title, req.right.text),
  };
  const { editor, model } = panes.center;
  // The disk image may advance after Save while SVN still considers the
  // conflict unresolved. Keep that image separate from all three inputs.
  let working = req.workingText;
  let disposed = false;
  function rail(column: string) {
    const slot = div('vp-compare-rail');
    slot.style.gridColumn = column;
    const controls = div('vp-compare-arrows');
    slot.append(controls);
    grid.append(slot);
    return controls;
  }
  const rails = { left: rail('2'), right: rail('4') };
  let selected = Math.max(0, states.findIndex(s => !s.decision));
  let internal = false;
  let busy = false;
  let resolved = false;
  let savedVersion = restore && working === initialResult ? model.getAlternativeVersionId() : undefined;
  let syncing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const snapshots = new Map<number, State[]>();
  const remember = () => {
    snapshots.set(model.getAlternativeVersionId(), states.map(s => ({ ...s })));
    if (snapshots.size > 100) snapshots.delete(snapshots.keys().next().value!);
  };
  remember();
  const dirty = () => savedVersion !== model.getAlternativeVersionId();
  const remaining = () => states.filter(s => !s.decision).length;
  const persist = async (resolve: boolean) => {
    if (busy || remaining() || resolved || (resolve && dirty())) return;
    busy = true;
    error.textContent = '';
    editor.updateOptions({ readOnly: true });
    update();
    try {
      const text = model.getValue();
      const version = model.getAlternativeVersionId();
      if (resolve) {
        await req.onResolved!(text);
        resolved = true;
        if (req.path) drafts.delete(req.path);
      } else {
        await save('right', text);
        savedVersion = version;
        working = text;
        if (req.path) drafts.delete(req.path);
      }
    } catch (err) {
      error.textContent = String(err);
    } finally {
      busy = false;
      if (!disposed) {
        editor.updateOptions({ readOnly: resolved });
        update();
      }
    }
  };
  const saveBtn = button('Save result', 'Save result to working copy (Ctrl+S)', () => void persist(false));
  const resolveBtn = button('Mark resolved', 'Mark saved SVN conflict resolved', () => void persist(true));
  const info = () => {
    for (const b of tools.querySelectorAll('button[data-conflict-only]')) {
      (b as HTMLButtonElement).disabled = resolved || busy || !plan[selected]?.conflict;
    }
    status.textContent = resolved ? 'Resolved' : (plan.length ? selected + 1 : 0) + ' / ' + plan.length +
      ' · ' + remaining() + ' pending' + (states[selected]?.decision ? ' · ' + states[selected]!.decision : '');
    saveBtn.disabled = busy || resolved || !!remaining() || !dirty();
    resolveBtn.disabled = busy || resolved || !!remaining() || dirty();
    panes.center.label.textContent = (dirty() ? '● ' : '') + panes.center.label.title;
  };
  function jump(i: number, pending = false) {
    if (!plan.length) return;
    selected = (i + plan.length) % plan.length;
    if (pending) {
      for (let n = 0; n < plan.length && states[selected]!.decision; n++) selected = (selected + 1) % plan.length;
    }
    update(true);
  }
  function apply(index: number, choice: Choice) {
    if (resolved || busy) return;
    selected = index;
    const b = plan[index];
    const state = states[index];
    if (!b || !state || (!b.conflict && (choice === 'both' || choice === 'reverse'))) return;
    if (choice !== 'manual') {
      if (state.crossed) {
        error.textContent = 'This edit spans several blocks. Review manually or undo it first.';
        return;
      }
      const lines = choice === 'base' ? original(b) : choice === 'both' ? b.left.concat(b.right)
        : choice === 'reverse' ? b.right.concat(b.left) : b[choice];
      const edit = blockEdit(model.getLinesContent(), state, lines, model.getEOL());
      const delta = lines.length - (state.end - state.start);
      internal = true;
      try {
        editor.pushUndoStop();
        editor.executeEdits('merge', [edit]);
        editor.pushUndoStop();
      } finally { internal = false; }
      state.end += delta;
      for (const s of states.slice(index + 1)) { s.start += delta; s.end += delta; }
    }
    state.decision = choice;
    state.rejected = undefined;
    remember();
    update();
  }
  function reject(index: number, side: Side) {
    if (busy || resolved) return;
    selected = index;
    const state = states[index]!;
    if (state.decision === 'both' || state.decision === 'reverse') {
      return apply(index, side === 'left' ? 'right' : 'left');
    }
    if (state.rejected === side) state.rejected = undefined;
    else if (!plan[index]!.conflict || state.rejected || state.decision === side) return apply(index, 'base');
    else if (!state.decision) state.rejected = side;
    remember();
    update();
  }
  function restart(auto: boolean) {
    if (busy || resolved) return;
    if (!window.confirm('Replace the result with ' + (auto ? 'the automatic merge' : 'the original base') + '?')) return;
    internal = true;
    try {
      editor.pushUndoStop();
      editor.executeEdits('merge.restart', [{ range: model.getFullModelRange(), text: initial(auto) }]);
      editor.pushUndoStop();
    } finally { internal = false; }
    remember();
    jump(0, true);
  }
  tools.append(button('↑', 'Previous difference', () => jump(selected - 1)), status,
    button('↓', 'Next difference', () => jump(selected + 1)),
    button('Next pending', 'Next unhandled block', () => jump(selected + 1, true)),
    button('L + R', 'Accept left then right', () => apply(selected, 'both')),
    button('R + L', 'Accept right then left', () => apply(selected, 'reverse')),
    button('Base', 'Restore this block', () => apply(selected, 'base')),
    button('Keep edit', 'Accept edited block', () => apply(selected, 'manual')),
    button('From base', 'Restart from original', () => restart(false)),
    button('Auto', 'Restart with non-conflicting changes', () => restart(true)), saveBtn);
  for (const b of tools.querySelectorAll('button')) {
    if (b.textContent === 'L + R' || b.textContent === 'R + L') b.dataset.conflictOnly = '';
  }
  if (req.onResolved) tools.append(resolveBtn);
  const lineHeight = () => editor.getOption(m.editor.EditorOption.lineHeight);
  function scrollRails() {
    for (const rail of Object.values(rails)) rail.style.transform = 'translateY(' + -editor.getScrollTop() + 'px)';
  }
  function update(reveal = false) {
    clearTimeout(timer);
    const gaps: Record<Pane, [number, number][]> = { left: [], center: [], right: [] };
    const marks: Record<Pane, m.editor.IModelDeltaDecoration[]> = { left: [], center: [], right: [] };
    let l = 0, r = 0, top = 0, centerEnd = 0, baseEnd = 0, focus = 0;
    rails.left.replaceChildren();
    rails.right.replaceChildren();
    plan.forEach((b, index) => {
      const s = states[index]!;
      const shared = b.start - baseEnd;
      const mid = s.start - centerEnd;
      l += shared;
      r += shared;
      if (mid > shared) { gaps.left.push([l, mid - shared]); gaps.right.push([r, mid - shared]); }
      if (shared > mid) gaps.center.push([s.start, shared - mid]);
      top += Math.max(shared, mid);
      const offsets = { left: l, center: s.start, right: r };
      const lengths = { left: b.left.length, center: s.end - s.start, right: b.right.length };
      const height = Math.max(1, ...Object.values(lengths));
      if (selected === index) focus = top;
      for (const key of keys) {
        const start = offsets[key], size = lengths[key];
        if (size < height) gaps[key].push([start + size, height - size]);
        if (size) marks[key].push({
          range: new m.Range(start + 1, 1, start + size, 1),
          options: { isWholeLine: true, className: !s.decision ? 'vp-compare-change' : 'vp-compare-right',
            linesDecorationsClassName: index === selected ? 'vp-compare-current' : undefined },
        });
        if (key === 'center' || !changed(b, key)) continue;
        const block = div('vp-compare-block' + (selected === index ? ' vp-current' : ''));
        block.style.top = top * lineHeight() + 'px';
        block.style.height = lineHeight() + 'px';
        const accept = button(key === 'left' ? '→' : '←', 'Apply ' + key + ' block ' + (index + 1), () => apply(index, key));
        const drop = button('×', 'Reject ' + key + ' block ' + (index + 1), () => reject(index, key));
        drop.classList.toggle('vp-rejected', s.rejected === key || s.decision === 'base' || s.decision === (key === 'left' ? 'right' : 'left'));
        block.append(accept, drop);
        rails[key].append(block);
      }
      top += height;
      baseEnd = b.end;
      centerEnd = s.end;
      l += lengths.left;
      r += lengths.right;
    });
    syncing = true;
    for (const key of keys) {
      const pane = panes[key];
      pane.marks.set(marks[key]);
      pane.editor.changeViewZones(accessor => {
        for (const id of pane.zones) accessor.removeZone(id);
        pane.zones = gaps[key].map(([afterLineNumber, heightInLines]) =>
          accessor.addZone({ afterLineNumber, heightInLines, domNode: div('vp-compare-gap') }));
      });
    }
    const scrollTop = reveal ? Math.max(0, focus * lineHeight() - editor.getLayoutInfo().height / 3) : editor.getScrollTop();
    for (const p of Object.values(panes)) p.editor.setScrollTop(scrollTop, m.editor.ScrollType.Immediate);
    syncing = false;
    info();
    scrollRails();
  }
  for (const p of Object.values(panes)) {
    p.editor.onDidScrollChange(e => {
      if (syncing) return;
      syncing = true;
      for (const other of Object.values(panes)) {
        if (other !== p) other.editor.setScrollPosition({ scrollTop: e.scrollTop, scrollLeft: e.scrollLeft }, m.editor.ScrollType.Immediate);
      }
      scrollRails();
      syncing = false;
    });
  }
  root.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      void persist(false);
    }
  }, true);
  editor.onDidChangeConfiguration(e => { if (e.hasChanged(m.editor.EditorOption.lineHeight)) update(); });
  editor.onDidChangeCursorPosition(e => {
    if (internal) return;
    const i = states.findIndex(s => e.position.lineNumber > s.start && e.position.lineNumber <= s.end);
    if (i >= 0 && i !== selected) { selected = i; update(); }
  });
  model.onDidChangeContent(event => {
    if (internal) return;
    const previous = snapshots.get(model.getAlternativeVersionId());
    if (previous) states = previous.map(s => ({ ...s }));
    else {
      // Manual edits translate subsequent block coordinates. An edit crossing
      // boundaries must be reviewed explicitly before replacing any block.
      for (const { range, text } of event.changes) {
        const first = range.startLineNumber - 1;
        const last = range.endLineNumber - 1;
        const delta = text.split('\n').length - 1 - (last - first);
        for (const s of states) {
          if (last < s.start) { s.start += delta; s.end += delta; }
          else if (first < s.end || (first === s.start && s.start === s.end)) {
            s.decision = undefined;
            s.rejected = undefined;
            if (first < s.start || last >= s.end) s.crossed = true;
            s.start = Math.min(s.start, first);
            s.end = Math.max(s.start, s.end + delta);
          }
        }
      }
      remember();
    }
    info();
    clearTimeout(timer);
    timer = setTimeout(() => update(), 80);
  });
  jump(0, true);
  info();
  return () => {
    disposed = true;
    clearTimeout(timer);
    if (req.path && req.base && !resolved && (restore || savedVersion !== undefined || model.getVersionId() > 1 ||
        states.some(s => s.rejected || s.decision === 'base' || s.decision === 'manual'))) {
      drafts.set(req.path, { base: req.base.text, left: req.left.text, right: req.right.text,
        working, text: model.getValue(), states });
      if (drafts.size > 4) drafts.delete(drafts.keys().next().value!);
    }
    for (const pane of Object.values(panes)) {
      pane.editor.dispose();
      pane.model.dispose();
    }
  };
}
