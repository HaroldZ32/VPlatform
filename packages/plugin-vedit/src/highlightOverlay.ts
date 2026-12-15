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
  let lastLarge = false;
  const visible = new Set<Element>();
  const contents = new WeakMap<Element, string>();
  let observer: IntersectionObserver | undefined;

  // Keep the native textarea and the overlay at the same scroll height. For large
  // files only materialize syntax spans in and just beyond the viewport.
  function observe(node: HTMLSpanElement): void {
    if (typeof IntersectionObserver === 'undefined') {
      visible.add(node);
      return;
    }
    observer ??= new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const block = entry.target as HTMLSpanElement;
        const text = contents.get(block);
        if (text === undefined || !lastLarge) continue;
        if (entry.isIntersecting) {
          visible.add(block);
          block.innerHTML = highlightSourceToHtml(text, lastLanguage ?? 'plaintext');
        } else if (visible.delete(block)) {
          block.textContent = text;
        }
      }
    }, { root: pre, rootMargin: '600px 0px' });
    observer.observe(node);
  }

  function clear(): void {
    observer?.disconnect();
    visible.clear();
    pre.innerHTML = '';
    blocks.length = 0;
    lastText = undefined;
  }

  function update(text: string, languageId: string): void {
    const language = languageId.toLowerCase();
    if (text === lastText && language === lastLanguage) return;

    const large = text.length > MAX_HIGHLIGHT_CHARS;
    const sv = language === 'systemverilog' || language === 'verilog';
    const chunks = large || sv ? splitHighlightBlocks(text, !sv) : [text];
    const wasUnsplit = lastText !== undefined && blocks.length === 0;
    if (lastLanguage !== language || lastLarge !== large || (chunks.length > 1 && wasUnsplit)) {
      clear();
    }
    lastText = text;
    lastLanguage = language;
    lastLarge = large;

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
      if (large) contents.set(node, blockText);
      if (!previous) {
        node.className = 'vp-vedit-highlight-block';
        pre.append(node);
        if (large) observe(node);
      }
      node.innerHTML = large && !visible.has(node)
        ? escapeHtml(blockText) : highlightSourceToHtml(blockText, language);
      blocks[index] = { node, text: blockText };
    }
    while (blocks.length > chunks.length) {
      const { node } = blocks.pop()!;
      observer?.unobserve(node);
      visible.delete(node);
      contents.delete(node);
      node.remove();
    }
  }

  return { clear, update };
}
