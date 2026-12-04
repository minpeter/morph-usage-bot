/**
 * Reliable clipboard copy that works on both HTTPS (Clipboard API) and
 * insecure LAN HTTP origins (http://10.x.x.x:8788) via hidden textarea fallback.
 * Mounts inside any active Radix dialog focus-scope so modal FocusScope never
 * steals focus away from execCommand("copy"), then restores prior focus.
 */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;
  if (typeof navigator !== "undefined" && navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to textarea fallback
    }
  }
  const prevActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const host = prevActive?.closest('[role="dialog"]') ?? document.body;
  const ta = document.createElement("textarea");
  try {
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.left = "-9999px";
    ta.style.opacity = "0";
    host.appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    if (ta.parentNode) ta.parentNode.removeChild(ta);
    prevActive?.focus({ preventScroll: true });
  }
}
