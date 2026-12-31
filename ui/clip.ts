// Small helpers of the task field and the corner panels: the command that starts an agent, the
// clipboard, and a span in short words.

/** What an agent types to take the board's comments and tasks. */
export const WATCH_COMMAND = "freym watch";

/** Puts the words on the clipboard: the Clipboard API, else a picked text field (an older Safari). */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const f = document.createElement("textarea");
    f.value = text;
    f.setAttribute("readonly", "");
    f.style.cssText = "position:fixed;top:0;left:0;opacity:0;";
    document.body.appendChild(f);
    f.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    f.remove();
    return ok;
  }
}

/** A span in short words: now, 14 min, 2 h, 3 d. */
export function since(ms: number): string {
  if (ms < 60_000) return "now";
  if (ms < 60 * 60_000) return `${Math.floor(ms / 60_000)} min`;
  if (ms < 48 * 3_600_000) return `${Math.floor(ms / 3_600_000)} h`;
  return `${Math.floor(ms / 86_400_000)} d`;
}
