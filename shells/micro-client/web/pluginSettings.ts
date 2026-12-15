import type { Context } from 'cordis';
import type { Dispose, SettingsPage, SettingsPageContext } from '@vplatform/contracts';

export function installPluginSettings(ctx: Context) {
  const dialog = document.createElement('dialog');
  dialog.className = 'vp-plugin-settings';
  dialog.ariaLabel = 'Plugin Settings';
  const heading = document.createElement('div');
  heading.className = 'vp-modal-header';
  heading.textContent = 'Plugin Settings';
  const close = document.createElement('button');
  close.className = 'vp-btn vp-btn-sm';
  close.textContent = 'Close';
  const nav = document.createElement('nav');
  nav.ariaLabel = 'Settings pages';
  const content = document.createElement('section');
  dialog.append(heading, close, nav, content);
  document.body.append(dialog);

  let active: SettingsPage | undefined;
  let current: SettingsPageContext | undefined;
  let controller: AbortController | undefined;
  let dispose: Dispose | void;
  let lastId: string | undefined;

  function cleanup(fn: Dispose | void) {
    try { fn?.(); }
    catch (error) { ctx.activity.failure('Plugin Settings', 'Could not release settings page', error); }
  }

  function clear() {
    active = current = undefined;
    controller?.abort();
    controller = undefined;
    cleanup(dispose);
    dispose = undefined;
    content.replaceChildren();
  }

  function dismiss() {
    dialog.close();
    clear();
  }
  function canLeave() {
    try { return current?.canLeave?.() !== false; }
    catch (error) {
      ctx.activity.failure('Plugin Settings', 'Could not check for unsaved edits', error);
      return window.confirm('Could not check for unsaved edits. Leave this page?');
    }
  }
  close.onclick = () => { if (canLeave()) dismiss(); };
  dialog.oncancel = event => { event.preventDefault(); close.click(); };
  dialog.onkeydown = event => event.stopPropagation();

  async function select(page: SettingsPage, focus?: string) {
    if (active?.id === page.id || !canLeave()) return;
    clear();
    active = page;
    lastId = page.id;
    for (const button of nav.querySelectorAll('button')) {
      button.ariaPressed = String(button.dataset.page === page.id);
    }
    content.ariaLabel = page.title;
    content.scrollTop = 0;
    const host = document.createElement('div');
    const status = document.createElement('div');
    status.setAttribute('role', 'status');
    status.textContent = 'Loading…';
    content.append(status, host);
    controller = new AbortController();
    const session: SettingsPageContext = {
      signal: controller.signal, focus,
      close: () => { if (current === session) dismiss(); },
    };
    current = session;
    try {
      const release = await page.mount(host, session);
      if (current !== session) return cleanup(release);
      dispose = release;
      status.remove();
    } catch (error) {
      if (current !== session) return;
      current = undefined;
      controller.abort();
      host.remove();
      status.setAttribute('role', 'alert');
      status.textContent = error instanceof Error ? error.message : String(error);
      const retry = document.createElement('button');
      retry.className = 'vp-btn';
      retry.textContent = 'Retry';
      retry.onclick = () => { clear(); void select(page, focus); };
      content.append(retry);
    }
  }

  function refresh(id?: string, focus?: string) {
    const pages = ctx.settings.listPages();
    if (active && !pages.some(p => p.id === active?.id)) clear();
    nav.replaceChildren();
    for (const page of pages) {
      const button = document.createElement('button');
      button.dataset.page = page.id;
      button.textContent = page.title;
      button.ariaPressed = String(page.id === active?.id);
      button.onclick = () => void select(page);
      nav.append(button);
    }
    const target = pages.find(p => p.id === (id ?? lastId)) ?? pages[0];
    if (target) void select(target, focus);
    else content.textContent = 'No plugins have registered settings.';
  }

  ctx.on('settings/pagesChanged', () => { if (dialog.open) refresh(); });
  ctx.on('settings/open', (id, focus) => {
    if (!dialog.open) dialog.showModal();
    refresh(id, focus);
  });
  ctx.effect(() => () => { clear(); dialog.remove(); });
  ctx.command.registerCommand({
    id: 'workbench.pluginSettings', title: 'Plugin Settings', category: 'Workbench', keybinding: 'Ctrl+,',
    handler: id => ctx.settings.open(typeof id === 'string' ? id : undefined),
  });
}
