export function createInlineCompletion(
  textarea: HTMLTextAreaElement,
  highlight: HTMLElement,
  request: (prefix: string, suffix: string) => Promise<string | undefined>,
) {
  let pending: { readonly offset: number; readonly text: string } | undefined;
  let suggestion: string | undefined;
  let ghost: HTMLSpanElement | undefined;

  const cancel = (): boolean => {
    const wasPending = pending !== undefined;
    pending = undefined;
    suggestion = undefined;
    ghost?.remove();
    ghost = undefined;
    return wasPending;
  };

  const stillAt = (offset: number, text: string): boolean =>
    textarea.selectionStart === offset && textarea.selectionEnd === offset && textarea.value === text;

  const render = (): void => {
    if (!pending || !suggestion || (ghost && highlight.contains(ghost))) return;
    let offset = pending.offset;
    const walker = document.createTreeWalker(highlight, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.textContent?.length ?? 0;
      if (offset > length) {
        offset -= length;
        continue;
      }
      ghost = document.createElement('span');
      ghost.className = 'vp-vedit-inline-completion';
      ghost.style.color = 'var(--vp-text-muted)';
      ghost.textContent = suggestion;
      const position = document.createRange();
      position.setStart(node, offset);
      position.insertNode(ghost);
      highlight.scrollLeft = textarea.scrollLeft;
      highlight.scrollTop = textarea.scrollTop;
      return;
    }
  };

  const trigger = async (): Promise<boolean> => {
    cancel();
    const { selectionStart: offset, value: text } = textarea;
    if (textarea.selectionEnd !== offset) return false;
    const target = { offset, text };
    pending = target;
    try {
      const result = await request(text.slice(0, offset), text.slice(offset));
      if (pending !== target) return false;
      if (!result || !stillAt(offset, text)) {
        cancel();
        return false;
      }
      suggestion = result;
      render();
      return true;
    } catch (error) {
      if (pending !== target) return false;
      cancel();
      throw error;
    }
  };

  const accept = (): boolean => {
    if (!pending || !suggestion || !stillAt(pending.offset, pending.text)) return false;
    const { offset } = pending;
    const value = suggestion;
    cancel();
    textarea.setRangeText(value, offset, offset, 'end');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  };

  const cursorChanged = (): void => {
    if (pending && !stillAt(pending.offset, pending.text)) cancel();
  };

  return { trigger, cancel, accept, cursorChanged, render };
}
