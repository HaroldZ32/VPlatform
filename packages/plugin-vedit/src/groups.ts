import type { EditorPanelCallbacks } from './renderer.js';

export type Edge = 'left' | 'right' | 'top' | 'bottom';

export class EditorGroup {
  tabs: string[] = [];
  active?: string;
  element?: HTMLElement;
  surface?: EditorPanelCallbacks['surface'];
  callbacks?: EditorPanelCallbacks;

  remove(uri: string) {
    const index = this.tabs.indexOf(uri);
    if (index < 0) return;
    this.tabs.splice(index, 1);
    if (this.active === uri) this.active = this.tabs[index] ?? this.tabs.at(-1);
  }
}

interface Split {
  first: Pane;
  second: Pane;
  vertical: boolean;
  ratio: number;
}
type Pane = EditorGroup | Split;

// Persistent tree so a perpendicular split affects only the target pane.
function replace(node: Pane, target: EditorGroup, next?: Pane): Pane | undefined {
  if (node === target) return next;
  if (node instanceof EditorGroup) return node;
  const first = replace(node.first, target, next);
  const second = replace(node.second, target, next);
  if (!first || !second) return first ?? second;
  node.first = first;
  node.second = second;
  return node;
}

export class EditorGroups {
  current = new EditorGroup();
  readonly all = [this.current];
  private tree: Pane = this.current;
  private dirty = true;

  layout(host: HTMLElement, mount: (group: EditorGroup) => HTMLElement) {
    if (!this.dirty && host.firstChild) return;
    this.dirty = false;
    const render = (pane: Pane): HTMLElement => {
      if (pane instanceof EditorGroup) return pane.element ?? mount(pane);
      const split = document.createElement('div');
      split.className = 'vp-editor-split';
      split.style.flexDirection = pane.vertical ? 'column' : 'row';
      const first = render(pane.first);
      const second = render(pane.second);
      split.append(first, separator(first, second, pane), second);
      return split;
    };
    const root = render(this.tree);
    root.style.flexGrow = '1';
    host.replaceChildren(root);
  }

  select(uri: string) {
    if (!this.current.tabs.includes(uri)) {
      this.current = this.all.find(group => group.tabs.includes(uri)) ?? this.current;
      if (!this.current.tabs.includes(uri)) this.current.tabs.push(uri);
    }
    this.current.active = uri;
  }

  move(source: EditorGroup, uri: string, target: EditorGroup, index: number, edge?: Edge, copy = false) {
    if (!source.tabs.includes(uri)) return;
    if (edge) {
      const next = new EditorGroup();
      this.dirty = true;
      const after = edge === 'bottom' || edge === 'right';
      this.all.splice(this.all.indexOf(target) + Number(after), 0, next);
      this.tree = replace(this.tree, target, {
        first: after ? target : next, second: after ? next : target,
        vertical: edge === 'top' || edge === 'bottom', ratio: .5,
      })!;
      target = next;
      // A split of the last tab shows two views of the same buffer.
      if (source.tabs.length === 1) copy = true;
    }
    if (target.tabs.indexOf(uri) >= 0 && target.tabs.indexOf(uri) < index) index--;
    if (!copy) source.remove(uri);
    target.remove(uri);
    target.tabs.splice(index, 0, uri);
    target.active = uri;
    this.current = target;
  }

  prune(dispose: (group: EditorGroup) => void) {
    for (const group of [...this.all]) {
      if (this.all.length === 1 || group.tabs.length) continue;
      this.tree = replace(this.tree, group)!;
      this.dirty = true;
      dispose(group);
      this.all.splice(this.all.indexOf(group), 1);
      if (group === this.current) this.current = this.all[0]!;
    }
  }
}

function separator(first: HTMLElement, second: HTMLElement, pane: Split) {
  const { vertical } = pane;
  const resize = () => {
    first.style.flexGrow = String(2 * pane.ratio);
    second.style.flexGrow = String(2 * (1 - pane.ratio));
  };
  resize();
  const bar = document.createElement('div');
  bar.className = 'vp-editor-divider';
  bar.setAttribute('role', 'separator');
  bar.setAttribute('aria-orientation', vertical ? 'horizontal' : 'vertical');
  bar.onpointerdown = event => {
    bar.setPointerCapture(event.pointerId);
    const bounds = first.getBoundingClientRect();
    const start = vertical ? bounds.top : bounds.left;
    const size = vertical ? bounds.height + second.clientHeight : bounds.width + second.clientWidth;
    bar.onpointermove = e => {
      const offset = (vertical ? e.clientY : e.clientX) - start;
      pane.ratio = Math.max(.12, Math.min(.88, offset / size));
      resize();
    };
    bar.onlostpointercapture = () => { bar.onpointermove = null; };
  };
  return bar;
}
