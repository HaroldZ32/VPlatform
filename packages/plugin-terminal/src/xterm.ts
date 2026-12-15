import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import type { XtermRuntimeAdapter } from './index.js';

interface TerminalView {
  readonly terminal: Terminal;
  readonly fit: FitAddon;
  readonly element: HTMLElement;
  opened: boolean;
  cols: number;
  rows: number;
}

export function createXtermAdapter(): XtermRuntimeAdapter {
  const views = new Map<string, TerminalView>();
  const input = new Set<Parameters<XtermRuntimeAdapter['onInput']>[0]>();
  const resize = new Set<Parameters<XtermRuntimeAdapter['onResize']>[0]>();
  let active: string | undefined;
  let viewport: HTMLElement | undefined;
  let observer: ResizeObserver | undefined;
  let themeObserver: MutationObserver | undefined;
  let shouldFocus = false;

  const getView = (id: string): TerminalView => {
    const existing = views.get(id);
    if (existing) return existing;
    const element = document.createElement('div');
    element.className = 'vp-terminal-view';
    const terminal = new Terminal({ cursorBlink: true });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.onData((data) => {
      if (active === id) for (const cb of input) cb(id, data);
    });
    const view: TerminalView = { terminal, fit, element, opened: false, cols: 0, rows: 0 };
    views.set(id, view);
    return view;
  };

  const refresh = (): void => {
    if (!viewport?.isConnected || !viewport.clientWidth || !viewport.clientHeight || !active) return;
    const view = getView(active);
    const style = getComputedStyle(viewport);
    const fontFamily = style.getPropertyValue('--vp-font-mono').trim();
    const fontSize = Number.parseFloat(style.getPropertyValue('--vp-code-font-size'));
    const background = style.getPropertyValue('--vp-term-bg').trim();
    const foreground = style.getPropertyValue('--vp-term-fg').trim();
    if (fontFamily) view.terminal.options.fontFamily = fontFamily;
    if (fontSize > 0) view.terminal.options.fontSize = fontSize;
    if (background && foreground) {
      view.terminal.options.theme = { background, foreground, cursor: foreground };
    }
    if (!view.opened) {
      view.terminal.open(view.element);
      view.opened = true;
    }
    const size = view.fit.proposeDimensions();
    if (size) {
      const cols = Math.max(size.cols, 10);
      const rows = Math.max(size.rows, 4);
      if (view.cols !== cols || view.rows !== rows) {
        view.cols = cols;
        view.rows = rows;
        view.terminal.resize(cols, rows);
        for (const cb of resize) cb(active, cols, rows);
      }
    }
    if (shouldFocus) {
      shouldFocus = false;
      view.terminal.focus();
    }
  };

  const attachActive = (): void => {
    if (!viewport) return;
    if (!active) {
      viewport.replaceChildren();
      return;
    }
    const view = getView(active);
    if (view.element.parentElement !== viewport) viewport.replaceChildren(view.element);
    refresh();
  };

  const unmount = (): void => {
    observer?.disconnect();
    themeObserver?.disconnect();
    viewport?.replaceChildren();
    viewport = undefined;
  };

  return {
    mount(container) {
      unmount();
      viewport = container;
      observer = new ResizeObserver(refresh);
      observer.observe(container);
      themeObserver = new MutationObserver(refresh);
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-vp-theme', 'style'] });
      attachActive();
    },
    unmount,
    removeSession(id) {
      const view = views.get(id);
      if (!view) return;
      view.terminal.dispose();
      view.element.remove();
      views.delete(id);
    },
    setActiveSession(id) {
      active = id;
      shouldFocus = id !== undefined;
      attachActive();
    },
    write(id, data) {
      getView(id).terminal.write(data);
    },
    onInput(cb) {
      input.add(cb);
      return () => { input.delete(cb); };
    },
    onResize(cb) {
      resize.add(cb);
      return () => { resize.delete(cb); };
    },
    dispose() {
      unmount();
      for (const view of views.values()) view.terminal.dispose();
      views.clear();
      input.clear();
      resize.clear();
    },
  };
}
