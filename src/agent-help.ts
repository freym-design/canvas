// The rules for a coding agent that works on a board: `freym agent-help` prints them, and an agent that the canvas
// starts gets them with its task. They live only here. A project's files hold one pointer to the command
// (src/knowledge.ts), so a new version of the rules reaches every project at once.

export const AGENT_HELP_CORE = `## freym: a canvas for HTML pages

This project has a local canvas. It shows HTML files, local addresses, images, videos, notes and sketches as nodes.
The board is \`.board/board.json\`. Do not edit it by hand: use the \`freym\` command.

### Look first
- \`freym comments\`      the open comments, with the file of each one
- \`freym list\`          the nodes of the page (\`--json\` for all fields), \`freym pages\` the pages
- \`freym serve --open\`  opens the canvas

### Put work on the board
- \`freym new "Task"\` makes a folder for the files of one task and prints it. Write your pages there.
- \`freym add page.html --title "Hero"\` puts a page on the board. \`--size desktop|tablet|mobile|WxH\`, \`--page P\`,
  \`--under <id>\` starts a new row under that node. It takes a local address too: \`freym add http://localhost:3000\`.
- \`freym add --pending "Title"\` shows a place for a result that is not ready. Fill it: \`freym set <id> --src page.html\`.
- \`freym text "Words"\` a title, \`freym text --file note.md\` a note, \`freym note <id> "…"\` a short remark on a node.
- \`freym set <id> --title … --caption … --w … --h …\` changes a node, \`freym rm <id>\` removes it (the file stays).
- After you add or change nodes, give the user their links: \`freym link <id> <id>\`.

### Answer comments
1. \`freym watch\` prints each comment when it comes. If your tool cannot keep a command running: \`freym watch --once\`.
2. \`freym hold <comment> --as "your name"\` before you start, so the user sees who works on it.
3. A line names the node's file, the element under the pin, and a picture. Look at the picture first: the coral dot is
   the place that the user means, and coral lines are the user's drawing. They are not a part of the design.
4. Change that file in place. Do not write a new file and rename it over the old one: the canvas follows the file.
5. \`freym progress <comment> "what happens now"\` shows a step on the canvas.
6. \`freym reply <comment> "what changed"\` closes it. A question for the user: \`--keep-open\`.
Change only what the comment asks for. Do not carry it into other code, or into something that is live, on your own.

### Pages
- Put real, interactive HTML on the board, not a screenshot of it.
- A page is the design itself. Explanations go in a caption or a note, not inside the page.
- Different ideas are different nodes, side by side. Small differences (a size, a space, a colour, an optional part)
  are one page with a settings node.

### Changes by the user
The user can change a page on the canvas (the Edit tool, \`E\`): words, places and sizes. The board writes them to the file:
moved or resized parts have a \`style\` of their own. Read the file again before you change it, and keep these changes.

### Settings nodes
A settings node gives the user sliders, switches and choices for a page. Never build such a panel inside the page.
Declare the controls in the page's <head>, and let its CSS read them:
\`\`\`html
<script type="application/freym-settings">
{ "params": {
  "density": { "group": "Overall", "label": "Density", "type": "range", "min": 0.5, "max": 2, "step": 0.05, "default": 1, "var": "--density" },
  "badge":   { "group": "Parts", "label": "Badge", "type": "toggle", "default": true, "attr": "badge" },
  "align":   { "group": "Layout", "label": "Align", "type": "select", "options": ["left", "center"], "default": "left", "attr": "align" }
} }
</script>
<style>
  :root { --density: 1; }
  .card { padding: calc(24px * var(--density)); }
  [data-badge="false"] .badge { display: none; }
  [data-align="center"] h1 { text-align: center; }
</style>
\`\`\`
- Types: range, toggle, select, color. "var" is a CSS variable on <html>, "attr" is a data attribute on <html>.
  A range gives a bare number: the CSS adds the unit.
- A page that draws with JavaScript reads \`window.__freymSettings\` and listens to the event \`freym:settings\`.
- Three to twelve controls, with wide ranges. \`freym settings check page.html\` finds mistakes.
- \`freym add page.html --settings\` adds the page with its settings node, \`freym settings add <id>\` adds one to a page
  that is on the board. More ids: one settings node for several pages with the same names.
- «Make default» and «Clone» on the node are for the user. Do not press them.

### Care
- The user's own nodes and files are theirs. Remove only what you made, or what the user asks you to remove.
- Commit only your own files, by path. Do not stop the server while another agent works.
`;

/** `freym agent-help`: the rules above. It has no topics. */
export function renderAgentHelp(args: string[]): { ok: true; text: string } | { ok: false; error: string } {
  if (args.length && args[0] !== "all") return { ok: false, error: `agent-help has no topics (got: ${args.join(" ")})` };
  return { ok: true, text: AGENT_HELP_CORE };
}
