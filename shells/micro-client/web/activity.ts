import type { Context } from 'cordis';
import type { ActivityEntry, PanelSpec } from '@vplatform/contracts';
import { ICONS } from './icons.js';

export const LOG_PANEL: PanelSpec = {
  id: 'vp-output', title: 'Output', component: 'activity-log', location: 'bottom',
};

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function button(label: string, action: () => void) {
  const btn = element('button', 'vp-activity-action', label);
  btn.type = 'button';
  btn.addEventListener('click', action);
  return btn;
}

const clock = new Intl.DateTimeFormat(undefined, {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function location(entry: ActivityEntry): string {
  const s = entry.span;
  return s ? [s.file, s.start_line, s.start_col].join(':') : '';
}

function format(entry: ActivityEntry): string {
  return [new Date(entry.timestamp).toISOString(), entry.level.toUpperCase(), entry.source,
    entry.message, entry.count > 1 ? '×' + entry.count : '', location(entry),
    entry.detail && '\n' + entry.detail].filter(Boolean).join(' ');
}

export function installActivity(ctx: Context): void {
  const activity = ctx.activity;
  // Some third-party plugins only use the browser console. Avoid serializing arbitrary objects.
  for (const level of ['warn', 'error'] as const) {
    const original = console[level];
    console[level] = (...args: unknown[]) => {
      original.apply(console, args);
      const error = args.find(arg => arg instanceof Error);
      const message = args.map(arg => arg instanceof Error ? arg.message :
        typeof arg === 'object' ? '[object]' : String(arg)).join(' ');
      activity.record({ level, source: 'Console', message, detail: error?.stack ?? new Error().stack });
    };
    ctx.effect(() => () => { console[level] = original; });
  }
  const bell = document.getElementById('vp-bell')!;
  const badge = element('span', 'vp-unread');
  bell.innerHTML = ICONS.bell;
  bell.append(badge);
  const popover = element('section', 'vp-notifications');
  popover.id = 'vp-notifications';
  popover.hidden = true;
  popover.setAttribute('aria-label', 'Notifications');
  const heading = element('div', 'vp-activity-tools');
  const notifications = element('div', 'vp-notification-list');
  const mark = button('Mark all read', () => activity.markRead());
  const close = () => {
    popover.hidden = true;
    bell.setAttribute('aria-expanded', 'false');
  };
  heading.append(element('strong', '', 'Notifications'), mark, button('Output', () => showLog()),
    button('Close', () => { close(); bell.focus(); }));
  popover.append(heading, notifications);
  document.body.append(popover);

  let reveal: ((id?: number) => void) | undefined;
  let refresh: (() => void) | undefined;
  const showLog = (id?: number) => {
    close();
    ctx.layout.openPanel(LOG_PANEL);
    reveal?.(id);
  };

  const visit = async (entry: ActivityEntry) => {
    close();
    if (entry.unread) activity.markRead(entry.id);
    if (entry.span) {
      try {
        await ctx.editor.openSpan(entry.span, { focus: true, highlight: true });
        return;
      } catch (error) {
        activity.failure('Navigation', 'Cannot open ' + location(entry), error);
      }
    }
    showLog(entry.id);
  };

  function row(entry: ActivityEntry, compact: boolean): HTMLElement {
    const node = element('div', 'vp-activity-row');
    node.dataset.level = entry.level;
    node.dataset.id = String(entry.id);
    node.classList.toggle('is-unread', entry.unread);
    const stamp = element('time', '', clock.format(entry.timestamp));
    stamp.title = new Date(entry.timestamp).toLocaleString();
    const severity = element('span', 'vp-activity-level', entry.level.toUpperCase());
    const source = element('span', 'vp-activity-source', entry.source);
    source.title = entry.source;
    const body = element('div', 'vp-activity-body');
    body.append(element('span', 'vp-activity-message', entry.message));
    if (entry.count > 1) body.append(element('b', 'vp-repeat', ' ×' + entry.count));
    if (entry.span) {
      const label = location(entry);
      const link = button(label, () => void visit(entry));
      link.title = 'Go to ' + label;
      link.className = 'vp-event-link';
      body.append(link);
    }
    if (compact) {
      const log = button('Log', () => {
        activity.markRead(entry.id);
        showLog(entry.id);
      });
      log.title = 'Reveal this event in Output';
      node.append(severity, source, stamp, log, body);
    } else {
      node.append(stamp, severity, source, body);
      if (entry.detail) {
        const detail = element('details', 'vp-activity-detail');
        detail.append(element('summary', '', 'Details'), element('pre', '', entry.detail));
        body.append(detail);
      }
    }
    if (compact || entry.span) {
      node.addEventListener('click', ev => {
        if (!(ev.target as Element).closest('button, details') && !window.getSelection()?.toString()) void visit(entry);
      });
    }
    return node;
  }

  // Reuse unchanged rows when entries arrive or the oldest entries expire.
  function listRenderer(parent: HTMLElement, compact: boolean) {
    const cache = new Map<ActivityEntry, HTMLElement>();
    return (entries: readonly ActivityEntry[], empty: string) => {
      if (!entries.length) {
        cache.clear();
        parent.replaceChildren(element('div', 'vp-activity-empty', empty));
        return;
      }
      if (!cache.size) parent.replaceChildren();
      const keep = new Set(entries);
      for (const [entry, node] of cache) {
        if (keep.has(entry)) continue;
        node.remove();
        cache.delete(entry);
      }
      let next = parent.firstElementChild;
      for (const entry of entries) {
        let node = cache.get(entry);
        if (!node) {
          node = row(entry, compact);
          cache.set(entry, node);
        }
        if (node !== next) parent.insertBefore(node, next);
        next = node.nextElementSibling;
      }
    };
  }

  const renderNotifications = listRenderer(notifications, true);
  ctx.layout.registerPanelComponent(LOG_PANEL.component, container => {
    const tools = element('div', 'vp-activity-tools');
    const filter = element('input', 'vp-log-filter');
    filter.type = 'search';
    filter.placeholder = 'Filter output…';
    filter.setAttribute('aria-label', 'Filter output');
    const level = element('select', '');
    level.setAttribute('aria-label', 'Log level');
    const source = element('select', '');
    source.setAttribute('aria-label', 'Log source');
    for (const key of ['', 'error', 'warn', 'info', 'debug']) level.add(new Option(key || 'All levels', key));
    const output = element('div', 'vp-activity-log');
    output.tabIndex = 0;
    output.setAttribute('role', 'log');
    output.setAttribute('aria-label', 'Read-only workbench output');
    output.setAttribute('aria-live', 'off');
    let visible: ActivityEntry[] = [];
    const renderLines = listRenderer(output, false);
    let follow = true;
    const followBtn = button('Follow', () => {
      follow = !follow;
      followBtn.setAttribute('aria-pressed', String(follow));
      if (follow) output.scrollTop = output.scrollHeight;
    });
    followBtn.setAttribute('aria-pressed', 'true');
    const copy = button('Copy', async () => {
      try {
        await navigator.clipboard.writeText(visible.map(format).join('\n'));
        copy.textContent = 'Copied';
        setTimeout(() => { copy.textContent = 'Copy'; }, 1200);
      } catch (error) {
        activity.failure('Output', 'Copy failed', error);
      }
    });
    copy.title = 'Copy all filtered entries with details';
    const clear = button('Clear', () => activity.clear());
    clear.title = 'Clear all output and notifications';
    tools.append(source, level, filter, followBtn, copy, clear);
    container.append(tools, output);
    const draw = () => {
      const all = activity.list();
      const sources = [...new Set(all.map(e => e.source))].sort();
      const previous = source.value;
      if (source.length !== sources.length + 1 || sources.some((s, i) => source.options[i+1]?.value !== s)) {
        source.replaceChildren(new Option('All sources', ''), ...sources.map(s => new Option(s, s)));
        source.value = sources.includes(previous) ? previous : '';
      }
      const needle = filter.value.toLowerCase();
      const matches = all.filter(e => (!source.value || source.value === e.source) &&
        (!level.value || level.value === e.level) && (!needle || format(e).toLowerCase().includes(needle)));
      visible = matches;
      renderLines(matches, all.length ? 'No matching entries' : 'No output yet');
      copy.disabled = !matches.length;
      clear.disabled = !all.length;
      if (follow) output.scrollTop = output.scrollHeight;
    };
    output.addEventListener('scroll', () => {
      if (follow && output.scrollHeight - output.clientHeight - output.scrollTop > 24) {
        follow = false;
        followBtn.setAttribute('aria-pressed', 'false');
      }
    });
    const observer = new ResizeObserver(() => {
      if (output.clientHeight && follow) output.scrollTop = output.scrollHeight;
    });
    observer.observe(output);
    refresh = draw;
    reveal = id => {
      if (id === undefined) { filter.focus(); return; }
      filter.value = source.value = level.value = '';
      follow = false;
      followBtn.setAttribute('aria-pressed', 'false');
      draw();
      output.querySelector('.is-selected')?.classList.remove('is-selected');
      const line = output.querySelector<HTMLElement>('[data-id="' + id + '"]');
      if (!line) return;
      line.classList.add('is-selected');
      const detail = line.querySelector('details');
      if (detail) detail.open = true;
      line.scrollIntoView({ block: 'center' });
      output.focus({ preventScroll: true });
    };
    filter.addEventListener('input', draw);
    level.addEventListener('change', draw);
    source.addEventListener('change', draw);
    draw();
    return () => { observer.disconnect(); refresh = undefined; reveal = undefined; };
  });

  const update = () => {
    const all = activity.list();
    const unread = all.filter(e => e.unread);
    const errors = unread.filter(e => e.level === 'error').length;
    badge.textContent = unread.length > 99 ? '99+' : String(unread.length);
    badge.hidden = !unread.length;
    bell.classList.toggle('has-errors', errors > 0);
    bell.title = 'Notifications · ' + errors + ' errors · ' + (unread.length - errors) + ' warnings unread';
    bell.setAttribute('aria-label', bell.title);
    mark.disabled = !unread.length;
    if (!popover.hidden) {
      const entries = all.filter(e => e.level !== 'debug').reverse();
      renderNotifications(entries, 'No notifications');
    }
    refresh?.();
  };
  const toggle = () => {
    if (!popover.hidden) return close();
    popover.hidden = false;
    bell.setAttribute('aria-expanded', 'true');
    update();
    notifications.scrollTop = 0;
  };
  bell.addEventListener('click', toggle);
  document.addEventListener('pointerdown', event => {
    if (!popover.contains(event.target as Node) && !bell.contains(event.target as Node)) close();
  });
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !popover.hidden) { close(); bell.focus(); }
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'u') {
      event.preventDefault();
      showLog();
    }
  });
  ctx.command.registerCommand({ id: 'workbench.output', title: 'Show Output', keybinding: 'Ctrl+Shift+U', handler: () => showLog() });
  ctx.command.registerCommand({ id: 'workbench.notifications', title: 'Toggle Notifications', handler: toggle });
  let frame = 0;
  ctx.on('activity/changed', () => {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; update(); });
  });
  update();
}
