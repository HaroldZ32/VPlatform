import type { ContextMenuItem } from '@vplatform/contracts';
import type { VcsChange, VcsWriteParams } from './types.js';

export function action(label: string, run: () => void, disabled = false) {
  const button = document.createElement('button');
  button.className = 'vp-btn vp-btn-sm';
  button.type = 'button';
  button.textContent = label;
  button.disabled = disabled;
  button.addEventListener('click', run);
  return button;
}

export function ask(title: string, fields: string[], done: (values: string[]) => void, initial = '') {
  const dialog = document.createElement('dialog');
  dialog.className = 'vp-svn-dialog';
  const form = document.createElement('form');
  const heading = document.createElement('strong');
  heading.textContent = title;
  form.append(heading);
  const inputs = fields.map((label, i) => {
    const input = document.createElement('input');
    input.className = 'vp-input';
    input.placeholder = label;
    input.required = true;
    input.value = i === 0 ? initial : '';
    form.append(input);
    return input;
  });
  const ok = action('Continue', () => {});
  ok.type = 'submit';
  form.append(action('Cancel', () => dialog.close()), ok);
  form.addEventListener('submit', ev => {
    ev.preventDefault();
    const values = inputs.map(input => input.value.trim());
    if (values.every(Boolean)) {
      dialog.close();
      done(values);
    }
  });
  dialog.onclose = () => dialog.remove();
  dialog.append(form);
  document.body.append(dialog);
  dialog.showModal();
}

export function showPatch(patch: string) {
  const dialog = document.createElement('dialog');
  dialog.className = 'vp-svn-dialog';
  const pre = document.createElement('pre');
  pre.textContent = patch;
  dialog.append(action('Copy patch', () => void navigator.clipboard.writeText(patch)),
    action('Save patch…', () => {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([patch], { type: 'text/plain' }));
      link.download = 'changes.patch';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    }), action('Close', () => dialog.close()), pre);
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}

export function fileActions(
  change: VcsChange, group: VcsChange[], write: (p: VcsWriteParams) => void,
  select: (files: VcsChange[]) => void, patch: (files: VcsChange[]) => void,
): ContextMenuItem[] {
  const paths = [change.path];
  if (change.untracked) return [
    { label: 'Ignore This File', action: () => write({ op: 'svn_ignore', paths }) },
    { label: 'Ignore Pattern…', action: () => ask('Ignore in this directory', ['Pattern, e.g. *.log'],
      ([name]) => write({ op: 'svn_ignore', paths, name })) },
  ];
  const items: ContextMenuItem[] = [
    { label: 'Rename…', disabled: change.kind === 'deleted', action: () =>
      ask('SVN Move', ['New working-copy path'], ([target]) => write({ op: 'svn_move', paths, target }), change.path) },
    { label: 'Move to Changelist…', action: () => ask('Changelist', ['Name'],
      ([name]) => write({ op: 'svn_changelist', name, paths })) },
    { label: 'Export Patch…', action: () => patch([change]) },
  ];
  if (change.changelist) items.push(
    { label: 'Remove from Changelist', action: () => write({ op: 'svn_changelist', mode: 'remove', paths }) },
    { label: 'Select Changelist · ' + change.changelist, action: () => select(group) },
    { label: 'Export Changelist Patch…', action: () => patch(group) },
  );
  return items;
}

interface RemoteRevision {
  revision: number;
  author: string;
  message: string;
  files: string[];
}

export function browseRepository(
  current: string,
  request: <T>(params: Record<string, unknown>) => Promise<T>,
  open: (title: string, text: string) => void,
) {
  const dialog = document.createElement('dialog');
  dialog.className = 'vp-svn-dialog';
  const input = document.createElement('input');
  input.className = 'vp-input';
  input.placeholder = 'Repository or file URL';
  input.value = current;
  const saved = document.createElement('div');
  const list = document.createElement('div');
  const status = document.createElement('div');
  const key = 'vp.svn.repositories';
  const bookmarks = new Set<string>();
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) || '[]');
    if (Array.isArray(stored)) for (const url of stored) if (typeof url === 'string') bookmarks.add(url);
  } catch { /* Session only. */ }
  const refresh = () => {
    saved.replaceChildren();
    for (const url of bookmarks) {
      saved.append(action(url, () => { input.value = url; void load(); }),
        action('×', () => { bookmarks.delete(url); refresh(); }));
    }
    try { localStorage.setItem(key, JSON.stringify([...bookmarks])); } catch { /* Session only. */ }
  };
  let generation = 0;
  const load = async (before?: number) => {
    const version = ++generation;
    const url = input.value.trim();
    list.replaceChildren();
    status.textContent = 'Loading…';
    try {
      const entries = await request<RemoteRevision[]>({ url, before });
      if (!dialog.open || version !== generation) return;
      status.textContent = entries.length ? '' : 'No revisions';
      for (const { revision, message, author, files } of entries) {
        const row = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = 'r' + revision + ' · ' + author + ' · ' + message;
        row.append(summary);
        for (const path of files) row.append(action(path, () => {
          void request<{ text: string }>({ url, path, revision: String(revision) }).then(({ text }) => {
            if (!dialog.open || version !== generation) return;
            dialog.close();
            open(path + ' · r' + revision, text);
          }).catch(error => { status.textContent = String(error); });
        }));
        list.append(row);
      }
      const last = entries.at(-1)?.revision;
      if (entries.length === 50 && last && last > 1) list.append(action('Older', () => void load(last - 1)));
    } catch (error) { if (version === generation) status.textContent = String(error); }
  };
  refresh();
  dialog.append(input, action('History', () => void load()), action('Bookmark', () => {
    const url = input.value.trim();
    if (!/^(https?|svn|file):\/\/[^@?#\s]+$/.test(url)) {
      status.textContent = 'Enter an SVN URL without credentials or query parameters.';
      return;
    }
    bookmarks.add(url);
    refresh();
  }), action('Close', () => dialog.close()), saved, status, list);
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}
