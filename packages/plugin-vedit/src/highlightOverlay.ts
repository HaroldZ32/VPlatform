import {
  escapeHtml,
  highlightSourceToHtml,
  MAX_HIGHLIGHT_CHARS,
  splitHighlightBlocks,
} from './syntaxHighlight.js';

type HighlightBlock = { readonly node: HTMLSpanElement; readonly text: string };

export function createHighlightOverlay(pre: HTMLElement) {
  const blocks: HighlightBlock[] = [];
  let lastText: string | undefined;
  let lastLanguage: string | undefined;
  let lastPlain = false;

  function clear(): void {
    pre.innerHTML = '';
    blocks.length = 0;
    lastText = undefined;
  }

  function update(text: string, languageId: string): void {
    const language = languageId.toLowerCase();
    if (text === lastText && language === lastLanguage) return;

    const plain = text.length > MAX_HIGHLIGHT_CHARS;
    const chunks = plain || language === 'systemverilog' || language === 'verilog'
      ? splitHighlightBlocks(text, plain)
      : [text];
    const wasUnsplit = lastText !== undefined && blocks.length === 0;
    if (chunks.length > 1 && (lastLanguage !== language || lastPlain !== plain || wasUnsplit)) {
      clear();
    }
    lastText = text;
    lastLanguage = language;
    lastPlain = plain;

    // The final newline keeps the overlay and textarea scroll heights aligned.
    if (chunks.length === 1) {
      blocks.length = 0;
      pre.innerHTML = `${highlightSourceToHtml(text, language)}\n`;
      return;
    }
    for (const [index, chunk] of chunks.entries()) {
      const blockText = index === chunks.length - 1 ? `${chunk}\n` : chunk;
      const previous = blocks[index];
      if (previous?.text === blockText) continue;
      const node = previous?.node ?? document.createElement('span');
      if (!previous) {
        node.className = 'vp-vedit-highlight-block';
        pre.append(node);
      }
      node.innerHTML = plain ? escapeHtml(blockText) : highlightSourceToHtml(blockText, language);
      blocks[index] = { node, text: blockText };
    }
    while (blocks.length > chunks.length) blocks.pop()?.node.remove();
  }

  return { clear, update };
}
