import { diffChars } from 'diff';
import { monaco as m, options } from './languages.js';
import { alignedDifferences, blockEdit, type Difference, type Side } from './compareLines.js';

type Version = { title: string; text: string };
interface CompareRequest {
  left: Version;
  right: Version;
  path?: string;
  leftPath?: string;
  onChange?: (side: Side, text: string) => void;
}
const sides = ['left', 'right'] as const;
const other = (side: Side): Side => side === 'left' ? 'right' : 'left';

function div(className: string) {
  const el = document.createElement('div');
  el.className = className;
  return el;
}
function button(label: string, title: string, run: () => void) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.title = title;
  b.setAttribute('aria-label', title);
  b.className = 'vp-btn vp-btn-sm';
  b.onclick = run;
  return b;
}

export function compareTwo(
  host: HTMLElement, req: CompareRequest, language: string,
  save: (side: Side, text: string) => Promise<void>,
): () => void {
  const root = div('vp-compare-two');
  const toolbar = div('vp-compare-tools');
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  const message = div('vp-compare-error');
  message.setAttribute('role', 'alert');
  const grid = div('vp-compare-pair');
  const rail = div('vp-compare-rail');
  const arrows = div('vp-compare-arrows');
  rail.append(arrows);
  root.append(toolbar, message, grid);
  host.append(root);

  let active: Side = req.path ? 'right' : 'left';
  let current = 0;
  let differences: Difference[] = [];
  let pending: ReturnType<typeof setTimeout> | undefined;
  let syncing = false;
  let closed = false;

  const pane = (side: Side, writable: boolean) => {
    const label = document.createElement('strong');
    label.title = req[side].title;
    const header = div('vp-compare-heading');
    const saveButton = button('Save', 'Save ' + side + ' file (Ctrl+S)', () => void persist(side));
    header.append(label);
    if (writable) header.append(saveButton);
    const box = div('vp-compare-code');
    grid.append(header, box);
    const model = m.editor.createModel(req[side].text, language);
    const editor = m.editor.create(box, {
      ...options(), model, readOnly: !writable, domReadOnly: !writable,
      folding: false, wordWrap: 'off', stickyScroll: { enabled: false },
      scrollbar: { horizontal: 'visible', vertical: 'visible' },
      ariaLabel: req[side].title,
    });
    return {
      editor, model, label, saveButton, writable, saving: false, error: '',
      savedId: model.getAlternativeVersionId(), zones: [] as string[],
      marks: editor.createDecorationsCollection(),
      selection: editor.createDecorationsCollection(),
    };
  };
  const panes = { left: pane('left', Boolean(req.leftPath)), right: pane('right', Boolean(req.path)) };
  grid.append(rail);
  if (!req.leftPath && !req.path) grid.classList.add('vp-compare-readonly');

  function updateHeader(side: Side) {
    const p = panes[side];
    const dirty = p.savedId !== p.model.getAlternativeVersionId();
    p.label.textContent = (dirty ? '● ' : '') + req[side].title + (p.writable ? '' : ' · Read only');
    p.saveButton.disabled = !dirty || p.saving;
    p.saveButton.textContent = p.saving ? 'Saving…' : 'Save';
    message.textContent = sides.map(s => panes[s].error).filter(Boolean).join(' · ');
  }

  async function persist(side: Side) {
    const p = panes[side];
    const version = p.model.getAlternativeVersionId();
    if (!p.writable || p.saving || version === p.savedId) return;
    const text = p.model.getValue();
    p.saving = true;
    updateHeader(side);
    try {
      // A failed edit notification (e.g. a changed external buffer) must not
      // silently permit a later save to overwrite the other edit.
      if (p.error) req.onChange?.(side, text);
      await save(side, text);
      p.savedId = version;
      if (!closed && version === p.model.getAlternativeVersionId()) p.error = '';
    } catch (e) {
      p.error = e instanceof Error ? e.message : String(e);
    } finally {
      p.saving = false;
      if (!closed) updateHeader(side);
    }
  }

  const prev = button('↑', 'Previous difference (Alt+Up)', () => navigate(-1));
  const next = button('↓', 'Next difference (Alt+Down)', () => navigate(1));
  const copy = (to: Side, index?: number) => button(to === 'left' ? '←' : '→',
    to === 'left' ? 'Copy block to left (Alt+Left)' : 'Copy block to right (Alt+Right)',
    () => apply(to, index ?? current));
  const copyLeft = copy('left');
  const copyRight = copy('right');
  toolbar.append(prev, next, status);
  if (req.leftPath) toolbar.append(copyLeft);
  if (req.path) toolbar.append(copyRight);
  const ignore = { spaces: false, case: false, blankLines: false };
  for (const [key, text] of [['spaces', 'Ignore whitespace'], ['case', 'Ignore case'], ['blankLines', 'Ignore blank lines']] as const) {
    const input = document.createElement('input');
    input.type = 'checkbox';
    const label = document.createElement('label');
    label.append(input, text);
    toolbar.append(label);
    input.onchange = () => {
      ignore[key] = input.checked;
      current = 0;
      scan();
      select(current, true);
    };
  }

  const lineHeight = () => panes.left.editor.getOption(m.editor.EditorOption.lineHeight);
  function moveRail() {
    arrows.style.transform = 'translateY(' + -panes.left.editor.getScrollTop() + 'px)';
  }
  function select(index: number, reveal = false) {
    current = Math.max(0, Math.min(index, differences.length - 1));
    const d = differences[current];
    status.textContent = d ? (current + 1) + ' / ' + differences.length : 'No differences';
    for (const b of [prev, next, copyLeft, copyRight]) b.disabled = !d;
    arrows.querySelector('.vp-current')?.classList.remove('vp-current');
    arrows.children[current]?.classList.add('vp-current');
    for (const side of sides) {
      const p = panes[side];
      const span = d?.[side];
      p.selection.set(span && span.start < span.end ? [{
        range: new m.Range(span.start + 1, 1, span.end, 1),
        options: { isWholeLine: true, linesDecorationsClassName: 'vp-compare-current' },
      }] : []);
    }
    if (d && reveal) {
      const ed = panes.left.editor;
      const top = Math.max(0, d.visualRow * lineHeight() - ed.getLayoutInfo().height / 3);
      ed.setScrollTop(top, m.editor.ScrollType.Immediate);
    }
  }
  function navigate(delta: number) {
    if (pending) scan();
    if (differences.length) select((current + delta + differences.length) % differences.length, true);
  }
  function apply(to: Side, index: number) {
    const p = panes[to];
    const d = differences[index];
    if (pending || !d || !p.writable) return;
    const from = other(to);
    const source = panes[from].model.getLinesContent().slice(d[from].start, d[from].end);
    const edit = blockEdit(p.model.getLinesContent(), d[to], source, p.model.getEOL());
    current = index;
    p.editor.focus();
    p.editor.pushUndoStop();
    p.editor.executeEdits('compare.block', [edit]);
    p.editor.pushUndoStop();
    scan();
  }

  function scan() {
    clearTimeout(pending);
    pending = undefined;
    const lines = { left: panes.left.model.getLinesContent(), right: panes.right.model.getLinesContent() };
    const blocks = alignedDifferences(lines.left, lines.right, ignore);
    differences = blocks.filter(d => !d.ignored);
    const marks: Record<Side, m.editor.IModelDeltaDecoration[]> = { left: [], right: [] };
    const top = panes.left.editor.getScrollTop();
    syncing = true;
    for (const side of sides) {
      const p = panes[side];
      p.editor.changeViewZones(accessor => {
        p.zones.forEach(id => accessor.removeZone(id));
        p.zones = [];
        for (const d of blocks) {
          const span = d[side];
          const opposite = d[other(side)];
          const count = span.end - span.start;
          const missing = opposite.end - opposite.start - count;
          if (missing > 0) {
            p.zones.push(accessor.addZone({
              afterLineNumber: span.end, heightInLines: missing, suppressMouseDown: true,
              domNode: div('vp-compare-gap'), marginDomNode: div('vp-compare-gap'),
            }));
          }
          if (d.ignored || !count) continue;
          const change = opposite.start !== opposite.end ? 'change' : side;
          marks[side].push({
            range: new m.Range(span.start + 1, 1, span.end, 1),
            options: {
              isWholeLine: true, className: 'vp-compare-' + change,
              overviewRuler: { color: change === 'change' ? '#D6A03C' : side === 'left' ? '#EE6571' : '#40AD7F',
                position: m.editor.OverviewRulerLane.Full },
            },
          });
        }
      });
    }
    // Character decoration is supplementary. Bound work on unrelated generated files.
    let budget = 1500;
    for (const d of differences) {
      const count = Math.min(d.left.end - d.left.start, d.right.end - d.right.start);
      for (let i = 0; i < count && budget-- > 0; i++) {
        const a = lines.left[d.left.start + i]!;
        const b = lines.right[d.right.start + i]!;
        if (a.length + b.length > 4000) continue;
        const cols = { left: 1, right: 1 };
        for (const part of diffChars(a, b, { maxEditLength: 96, ignoreCase: ignore.case }) ?? []) {
          for (const side of sides) {
            if (side === 'left' ? part.added : part.removed) continue;
            const row = d[side].start + i + 1;
            const col = cols[side];
            cols[side] += part.value.length;
            if (part.added || part.removed) marks[side].push({
              range: new m.Range(row, col, row, cols[side]),
              options: { inlineClassName: 'vp-compare-char-' + side },
            });
          }
        }
      }
    }
    for (const side of sides) {
      panes[side].marks.set(marks[side]);
      panes[side].editor.setScrollTop(top, m.editor.ScrollType.Immediate);
    }
    syncing = false;
    arrows.replaceChildren();
    if (req.leftPath || req.path) differences.forEach((d, index) => {
      const row = div('vp-compare-block');
      row.style.top = d.visualRow * lineHeight() + 'px';
      row.style.height = lineHeight() + 'px';
      if (req.leftPath) row.append(copy('left', index));
      if (req.path) row.append(copy('right', index));
      arrows.append(row);
    });
    moveRail();
    select(current);
  }

  for (const side of sides) {
    const p = panes[side];
    const ed = p.editor;
    ed.onDidFocusEditorText(() => { active = side; });
    ed.onDidChangeCursorPosition(e => {
      if (pending) return;
      const row = e.position.lineNumber - 1;
      const idx = differences.findIndex(d => row >= d[side].start && row < d[side].end);
      if (idx >= 0 && idx !== current) select(idx);
    });
    ed.onDidScrollChange(e => {
      if (syncing) return;
      syncing = true;
      panes[other(side)].editor.setScrollPosition({
        ...(e.scrollTopChanged && { scrollTop: e.scrollTop }),
        ...(e.scrollLeftChanged && { scrollLeft: e.scrollLeft }),
      }, m.editor.ScrollType.Immediate);
      syncing = false;
      moveRail();
    });
    if (p.writable) ed.onDidChangeModelContent(() => {
      try {
        req.onChange?.(side, p.model.getValue());
        p.error = '';
      } catch (e) {
        p.error = e instanceof Error ? e.message : String(e);
      }
      updateHeader(side);
      clearTimeout(pending);
      pending = setTimeout(scan, 100);
    });
    updateHeader(side);
  }
  panes.left.editor.onDidChangeConfiguration(e => {
    if (e.hasChanged(m.editor.EditorOption.lineHeight)) {
      clearTimeout(pending);
      pending = setTimeout(scan, 0);
    }
  });
  root.addEventListener('keydown', e => {
    if (e.isComposing) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      e.stopPropagation();
      void persist(panes[active].writable ? active : other(active));
    } else if (e.altKey && !e.shiftKey && !e.ctrlKey && e.key.startsWith('Arrow')) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') navigate(e.key === 'ArrowUp' ? -1 : 1);
      else apply(e.key === 'ArrowLeft' ? 'left' : 'right', current);
    }
  }, true);
  scan();
  select(0, true);
  panes[active].editor.focus();
  return () => {
    closed = true;
    clearTimeout(pending);
    for (const p of Object.values(panes)) {
      p.editor.dispose();
      p.model.dispose();
    }
    root.remove();
  };
}
