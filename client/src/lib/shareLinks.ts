/**
 * Everything the Lab and ghost challenges share is encoded in the URL hash,
 * so links work on the static build, offline, and without an account or API.
 */
export function labRoute(code: string): string {
  return `/lab/${encodeURIComponent(code)}`;
}

export function rivalRoute(code: string): string {
  return `/rival/${encodeURIComponent(code)}`;
}

export function absoluteHashUrl(route: string): string {
  if (typeof window === "undefined") return `#${route}`;
  return `${window.location.href.split("#")[0]}#${route}`;
}

/** Clipboard API first, then the old hidden-textarea trick for in-app browsers. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the selection-based copy below.
  }
  try {
    const field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.position = "fixed";
    field.style.opacity = "0";
    document.body.appendChild(field);
    field.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(field);
    return ok;
  } catch {
    return false;
  }
}

export type ShareOutcome = "shared" | "copied" | "cancelled" | "failed";

/**
 * Native share sheet where the browser has one, otherwise the copy-link path.
 * Closing the sheet is a decision, not a failure, so it reports "cancelled".
 */
export async function shareText(text: string, title = "Neon Path Puzzle"): Promise<ShareOutcome> {
  if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
    try {
      await navigator.share({ title, url: text });
      return "shared";
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return "cancelled";
      // Anything else (no permission, blocked gesture): fall back to copying.
    }
  }
  return (await copyText(text)) ? "copied" : "failed";
}
