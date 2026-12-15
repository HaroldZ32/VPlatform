import type { ContextMenuItem } from '@vplatform/contracts';
import type { SvnComparisonQuery } from './svnCompare.js';

export interface HistoryFile {
  root: string;
  path: string;
  revision: string;
  repositoryPath?: string;
  action?: string;
  source?: readonly [string, string];
}

export function fileQuery(file: HistoryFile, from: string, to: string): SvnComparisonQuery {
  const { root, path, repositoryPath, revision, source, action } = file;
  let copyFrom: string | undefined;
  if (from === 'BEFORE') {
    if (source) [copyFrom, from] = source;
    else if (!repositoryPath) from = 'PREVIOUS';
    else from = action === 'A' ? 'EMPTY' : String(Number(revision.replace(/^r/, '')) - 1);
  }
  if (action === 'D') {
    if (to === revision) to = 'EMPTY';
    if (from === revision) from = 'EMPTY';
  }
  return { root, path, from, to, file: { repositoryPath, copyFrom } };
}

export function revisionMenu(
  file: HistoryFile,
  compare: (query: SvnComparisonQuery) => void,
  open: (query: SvnComparisonQuery) => void,
  working: () => void,
  copy: (message: boolean) => void,
): ContextMenuItem[] {
  const { revision, action } = file;
  const against = (to: string) => () => compare(fileQuery(file, revision, to));
  return [
    { label: 'Compare With Version Before Change', action: () => compare(fileQuery(file, 'BEFORE', revision)) },
    { label: 'Compare With BASE', action: against('BASE'), disabled: action === 'D' },
    { label: 'Compare With HEAD', action: against('HEAD'), disabled: action === 'D' },
    { label: 'Compare With Current File', action: against('WORKING'), disabled: action === 'D' },
    { separator: true },
    { label: 'Open This Revision', disabled: action === 'D', action: () => open(fileQuery(file, 'EMPTY', revision)) },
    { label: 'Open Working File', action: working, disabled: action === 'D' },
    { separator: true },
    { label: 'Copy Revision Number', action: () => copy(false) },
    { label: 'Copy Full Message', action: () => copy(true) },
  ];
}

export class FileSelection {
  private revisions: string[] = [];
  private from = '';
  private to = '';

  reset() {
    this.revisions = [];
    this.from = this.to = '';
  }

  check(rev: string, checked: boolean) {
    this.revisions = this.revisions.filter(r => r !== rev);
    if (checked) this.revisions = [...this.revisions.slice(-1), rev];
    const sorted = this.revisions.map(r => Number(r.replace(/^r/, ''))).sort((a, b) => a - b);
    this.from = sorted.length === 2 ? String(sorted[0]) : '';
    this.to = sorted.length ? String(sorted.at(-1)) : '';
  }

  includes(rev: string) { return this.revisions.includes(rev); }

  controls(compare: (from: string, to: string) => void) {
    const form = document.createElement('form');
    form.className = 'vp-vcs-history-row';
    const field = (key: 'from' | 'to', label: string) => {
      const input = document.createElement('input');
      input.className = 'vp-input';
      input.placeholder = label;
      input.value = this[key];
      input.required = true;
      input.pattern = 'r?[0-9]+';
      input.addEventListener('input', () => { this[key] = input.value.trim(); });
      return input;
    };
    const go = document.createElement('button');
    go.className = 'vp-btn vp-btn-sm';
    go.type = 'submit';
    go.textContent = this.revisions.length === 2 ? 'Compare selected' : 'Compare revisions';
    form.append(field('from', 'From r…'), field('to', 'To r…'), go);
    form.addEventListener('submit', e => { e.preventDefault(); compare(this.from, this.to); });
    return form;
  }
}
