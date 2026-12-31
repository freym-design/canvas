// The pointer in a project's agent files. It holds no rules: `freym agent-help` prints them, so a new version of freym
// reaches every project, and a project's file never goes out of date.
import fs from "node:fs";
import path from "node:path";

export const AGENT_FILES = ["CLAUDE.md", "AGENTS.md", "GEMINI.md"];

const POINTER = `## freym

This project has a freym board: a local canvas for HTML pages, images, videos and sketches.
Before you work on the board or its comments, run \`freym agent-help\`: it prints the current rules.
`;

/**
 * Write the pointer into each agent file that the project has. With none: into new CLAUDE.md and AGENTS.md files.
 * `all`: into all three. A file that names `freym agent-help` already stays as it is.
 */
export function writePointer(root: string, opts: { all?: boolean } = {}): { file: string; action: "added" | "created" | "present" | "updated" }[] {
  const at = (names: string[]) => names.map((f) => path.join(root, f));
  const existing = at(AGENT_FILES).filter((f) => fs.existsSync(f));
  const targets = opts.all ? at(AGENT_FILES) : existing.length ? existing : at(["CLAUDE.md", "AGENTS.md"]);
  return targets.map((file) => {
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, POINTER);
      return { file, action: "created" as const };
    }
    const text = fs.readFileSync(file, "utf8");
    if (/(freym|board) agent-help/.test(text)) return { file, action: "present" as const };
    fs.writeFileSync(file, `${text}${text.endsWith("\n") ? "\n" : "\n\n"}${POINTER}`);
    return { file, action: "added" as const };
  });
}
