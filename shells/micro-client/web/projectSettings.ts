import type { ProjectSettings, ProjectUi, TargetKind, TargetSnapshot } from '@vplatform/contracts';

interface DialogOptions {
  snapshot: TargetSnapshot;
  ui: ProjectUi;
  pickFilelists?: (dir: string) => Promise<string[]>;
  pickDirectory?: () => Promise<string | null>;
  save: (settings: ProjectSettings) => Promise<void>;
  cancel: () => void;
  onError: (error: unknown) => void;
}

function entries(value: string): string[] {
  return [...new Set(value.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
}

export function renderProjectSettings(dialog: HTMLElement, options: DialogOptions): void {
  const { snapshot: snap, ui } = options;
  const prefix = snap.rootDir.replace(/\/+$/, '') + '/';
  const relative = (path: string) => path.startsWith(prefix) ? path.slice(prefix.length) || '.' : path;
  const header = document.createElement('div');
  header.className = 'vp-modal-header';
  header.textContent = 'Project Settings & Libraries';
  const path = document.createElement('code');
  path.textContent = prefix + 'vplatform.toml';
  path.className = 'vp-project-config-path';
  const form = document.createElement('form');
  form.className = 'vp-modal-form vp-project-settings';
  const grid = document.createElement('div');
  grid.className = 'vp-project-settings-grid';
  const error = document.createElement('div');
  error.setAttribute('role', 'alert');
  error.className = 'vp-target-error';
  error.hidden = true;
  const fail = (err: unknown) => {
    options.onError(err);
    error.hidden = false;
    error.textContent = err instanceof Error ? err.message : String(err);
  };
  const field = (title: string, element: HTMLElement) => {
    const label = document.createElement('label');
    label.textContent = title;
    element.className = 'vp-modal-input';
    label.append(element);
    grid.append(label);
    return label;
  };
  const button = (text: string, action: () => void) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'vp-btn vp-btn-sm';
    btn.textContent = text;
    btn.addEventListener('click', action);
    return btn;
  };
  const target = document.createElement('input');
  target.name = 'targetName';
  target.required = true;
  target.value = snap.targetName;
  field('Target name', target);
  const kind = document.createElement('select');
  kind.name = 'kind';
  for (const id of ['lint', 'sim', 'formal', 'synth', 'custom']) {
    kind.add(new Option(id, id, false, snap.kind === id));
  }
  field('Workflow', kind);
  const top = document.createElement('input');
  top.name = 'topModule';
  top.value = snap.targetTopModule ?? '';
  top.placeholder = snap.projectTopModule ? `Inherit: ${snap.projectTopModule}` : 'Auto-detect (e.g. soc_top)';
  field('Top Module', top).className = 'vp-top-module';
  const list = (name: string, title: string, values: string[], placeholder: string,
    pick?: () => Promise<string[]>) => {
    const area = document.createElement('textarea');
    area.name = name;
    area.rows = 3;
    area.spellcheck = false;
    area.placeholder = placeholder;
    area.value = values.join('\n');
    const label = field(title, area);
    if (pick) {
      const browse = button('Add…', async () => {
        try {
          const paths = await pick();
          area.value = entries([area.value, ...paths.map(relative)].join('\n')).join('\n');
        } catch (err) { fail(err); }
      });
      label.prepend(browse);
    }
    return area;
  };
  const pick = options.pickFilelists && (() => options.pickFilelists!(snap.rootDir));
  const shared = snap.autoFilelists?.length ? snap.autoFilelists : snap.projectFilelists ?? [];
  const scoped = snap.targetFilelists ?? [];
  const projectFiles = list('projectFilelists', 'Shared filelists',
    shared.map(relative), 'rtl/design.f', pick);
  const targetFiles = list('targetFilelists', 'Target filelists', scoped.map(relative), 'tb/sim.f', pick);
  const paths = list('libSearchPaths', 'Library search paths', snap.libSearchPaths ?? [],
    'libs/models\n$PDK_ROOT/cells', options.pickDirectory && (async () => {
      const dir = await options.pickDirectory!();
      return dir ? [dir] : [];
    }));
  const names = list('libNames', 'Library names', snap.libNames ?? [], 'cells.lib or cells.sv');
  const info = document.createElement('div');
  info.textContent = 'One entry per line. Paths are relative to the project root. The first matching library wins.';
  const defaults = document.createElement('label');
  const makeDefault = document.createElement('input');
  makeDefault.type = 'checkbox';
  makeDefault.name = 'makeDefault';
  makeDefault.checked = snap.defaultTarget === snap.targetName;
  defaults.append(makeDefault, ' Open this target by default');
  const summary = document.createElement('div');
  summary.textContent = `Save current UI · ${ui.theme} · ${ui.fontSize}px · VNC Crisp ${ui.vncCrisp ? 'on' : 'off'}`;
  const actions = document.createElement('div');
  actions.className = 'vp-modal-actions';
  const fresh = button('New Target', () => {
    target.value = '';
    target.placeholder = 'e.g. sim';
    kind.value = snap.kind === 'lint' ? 'sim' : 'lint';
    top.value = targetFiles.value = paths.value = names.value = '';
    makeDefault.checked = false;
    target.focus();
  });
  const save = document.createElement('button');
  save.type = 'submit';
  save.className = 'vp-btn vp-btn-primary';
  save.textContent = 'Save Project';
  actions.append(fresh, button('Cancel', options.cancel), save);
  form.append(info, grid, defaults, summary, error, actions);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (save.disabled) return;
    save.disabled = true;
    error.hidden = true;
    try {
      await options.save({
        snapshotId: snap.snapshotId, targetName: target.value.trim(), kind: kind.value as TargetKind,
        topModule: top.value.trim(), makeDefault: makeDefault.checked, projectFilelists: entries(projectFiles.value),
        targetFilelists: entries(targetFiles.value), libSearchPaths: entries(paths.value),
        libNames: entries(names.value), ...ui,
      });
    } catch (err) { fail(err); }
    finally { save.disabled = false; }
  });
  dialog.replaceChildren(header, path, form);
  target.select();
}
