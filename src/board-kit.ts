// A project's own rules for the agents that the canvas starts: `.board/rules.md`, plain Markdown.
import fs from "node:fs";
import path from "node:path";

const MAX_RULES = 40_000;

/** The rules of this project as a part of the agent's first message, or an empty text. */
export function formatBoardKitPrompt(root: string): string {
  try {
    const text = fs.readFileSync(path.join(root, ".board", "rules.md"), "utf8").trim().slice(0, MAX_RULES);
    return text ? `## Rules of this project (.board/rules.md)\n\n${text}\n` : "";
  } catch {
    return "";
  }
}

/** Rules of one page: none for now. */
export function formatPageKitPrompt(_root: string, _pageId: string): string {
  return "";
}
