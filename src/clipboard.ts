/**
 * Robust clipboard helper with fallback for non-secure contexts (e.g. plain HTTP, webviews)
 * and top-layer modal <dialog> elements (where document.body is inert).
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;

  // 1. Try modern async Clipboard API if available and context is secure
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }

  // 2. Synchronous fallback using a temporary textarea + ClipboardEvent.clipboardData
  try {
    const prevFocus = document.activeElement as HTMLElement | null;
    // When a <dialog> is opened with showModal(), everything outside it in document.body is inert
    // and cannot receive focus or selection. Append inside the active open <dialog> if present.
    const openDialogs = document.querySelectorAll('dialog[open]');
    const activeDialog =
      (prevFocus?.closest?.('dialog[open]') as HTMLElement | null) ??
      (openDialogs.length > 0 ? (openDialogs[openDialogs.length - 1] as HTMLElement) : null);
    const container = activeDialog ?? document.body;

    let copiedViaEvent = false;
    const handleCopyEvent = (e: ClipboardEvent) => {
      if (e.clipboardData) {
        e.preventDefault();
        e.clipboardData.setData('text/plain', text);
        copiedViaEvent = true;
      }
    };

    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '0';
    textarea.style.left = '0';
    textarea.style.width = '2em';
    textarea.style.height = '2em';
    textarea.style.padding = '0';
    textarea.style.border = 'none';
    textarea.style.outline = 'none';
    textarea.style.boxShadow = 'none';
    textarea.style.background = 'transparent';
    textarea.style.color = 'transparent';
    textarea.style.opacity = '0.01';
    textarea.style.fontSize = '16px';
    textarea.style.webkitUserSelect = 'text';
    textarea.style.userSelect = 'text';
    textarea.style.zIndex = '-1';

    document.addEventListener('copy', handleCopyEvent, true);
    container.appendChild(textarea);

    let ok = false;
    try {
      textarea.focus({ preventScroll: true });
      textarea.select();
      textarea.setSelectionRange(0, textarea.value.length);
      const hasSelection =
        document.activeElement === textarea &&
        (textarea.selectionEnd ?? 0) > (textarea.selectionStart ?? 0);
      const execOk = document.execCommand('copy');
      ok = copiedViaEvent || (execOk && hasSelection);
    } finally {
      document.removeEventListener('copy', handleCopyEvent, true);
      container.removeChild(textarea);
      try {
        prevFocus?.focus?.({ preventScroll: true });
      } catch {}
    }

    return ok;
  } catch {
    return false;
  }
}
