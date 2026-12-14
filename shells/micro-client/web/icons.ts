/**
 * Crisp 16px stroke SVG action icons matching VEdit's linear icon grammar (`stroke="currentColor"`).
 */

function svg(body: string): string {
  return `<svg class="vp-icon" xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

export const ICONS = {
  bell: svg('<path d="M5 10a7 7 0 0 1 14 0c0 5 2 6 2 7H3c0-1 2-2 2-7"/><path d="M10 20a2.4 2.4 0 0 0 4 0"/>'),
  folderOpen: svg(
    '<path d="M4 18.5V6.5A1.5 1.5 0 0 1 5.5 5H9l2 2h7.5A1.5 1.5 0 0 1 20 8.5v10a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5z"/><path d="M12 16v-5.5"/><path d="M9.5 12.5 12 10l2.5 2.5"/>',
  ),
  fileOpen: svg(
    '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M9 13h6"/><path d="M9 17h4"/>',
  ),
  save: svg(
    '<path d="M5 4h11l3 3v12a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4z"/><path d="M8 4v5h7V4"/><path d="M8 20v-6h8v6"/>',
  ),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/>'),
  findings: svg(
    '<path d="M12 9v4"/><path d="M12 17h.01"/><path d="M10.3 3.9 2.4 17.6A2 2 0 0 0 4.1 20.5h15.8a2 2 0 0 0 1.7-2.9L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
  ),
  schematic: svg(
    '<rect x="3" y="4" width="6" height="6" rx="1"/><rect x="15" y="4" width="6" height="6" rx="1"/><rect x="15" y="14" width="6" height="6" rx="1"/><path d="M9 7h6"/><path d="M12 7v10h3"/>',
  ),
  waveform: svg('<path d="M2 15h3V7h4v10h4V9h4v6h5"/>'),
  terminal: svg(
    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3"/><path d="M12 15h5"/>',
  ),
  format: svg('<path d="M4 7h16"/><path d="M4 12h10"/><path d="M4 17h13"/>'),
  theme: svg('<circle cx="12" cy="12" r="2.6" fill="currentColor" stroke="none"/><path d="M12 4a8 8 0 0 1 0 16"/>'),
  help: svg('<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 0 1 5 .8c0 1.7-2.5 2-2.5 3.7"/><path d="M12 17.5h.01"/>'),
  command: svg('<path d="M18 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3 3 3 0 0 0-3-3H6a3 3 0 0 0-3 3 3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3 3 3 0 0 0-3 3 3 3 0 0 0 3 3h12a3 3 0 0 0 3-3 3 3 0 0 0-3-3z"/>'),
  refresh: svg('<path d="M20 11a8 8 0 1 0 2 5.3"/><path d="M20 4v7h-7"/>'),
  layout: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/><path d="M9 14h12"/>'),
  ai: svg('<path d="M12 3 9.5 9.5 3 12l6.5 2.5L12 21l2.5-6.5L21 12l-6.5-2.5z"/>'),
  filelist: svg('<path d="M4 6h10"/><path d="M4 11h10"/><path d="M4 16h7"/><path d="M17 11v8"/><path d="M13 15h8"/>'),
  vcs: svg('<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M6 8.5v7"/><path d="M18 8.5c0 4-6 3.5-12 7"/>'),
} as const;
