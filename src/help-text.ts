// The words of `freym help`, and the names of the commands for «Did you mean …?».

export const HELP = `freym: a local canvas for HTML pages

Usage
  freym init [--no-agent-file] [--all-agent-files] [--git private|team]
                                      make .board/board.json here, and a pointer in CLAUDE.md / AGENTS.md / GEMINI.md
                                      (so agents find \`freym agent-help\`)
                                      --git private: .board/ and freym/ stay out of git on this computer (your
                                      .gitignore does not change); team: they go into git with your commits.
                                      Run it again to change the choice
  freym serve [--open] [--port 4470]  open this project on the one local server (starts it if needed)
                                      --foreground: the server in this terminal (Ctrl+C stops it)
  freym serve --stop                  stop the server
  freym projects [rm <slug>]          the projects on the server (the list: http://localhost:4470)
  freym status                        sizes: the board, its caches, the work folder; files that are not here
  freym new "Task" [--page P]         a folder for the files of one task in freym/ (the work folder); prints its path

Nodes
  freym add <file|url> [--title T] [--caption C] [--page P] [--x N --y N | --under ID]
                       [--size desktop|tablet|mobile|WxH] [--w N --h N] [--settings] [--agent A]
                                      an HTML page, a local address, an image or a video
                                      --caption: a short line under the node (bold, \`code\`, {ok: pill})
                                      --settings: with a settings node for the page
                                      --root <folder>: for a file outside the project, what its page may load
  freym add --pending "Title" [--dir <folder>] [--brief B] [--agent A] [--page P] [--size …]
                                      a placeholder for a result that is not there yet; its file goes in --dir
                                      (the folder from freym new), else in a new folder that it prints
  freym text "Words" [--size s|m|l|xl|xxl] [--page P] [--x N --y N | --under ID]
                                      a title; --under ID: a new row under that node, and what lies there moves down
  freym text --file note.md [--page P] [--x N --y N] [--w N] [--h N]
                                      a note: Markdown on the canvas (or: freym text - < note.md, --style note)
                                      --title T: its name in lists
  freym set <id> [--x N] [--y N] [--w N] [--h N] [--title T] [--src file|url] [--page P] [--settings]
                 [--failed "reason"] [--pending] [--brief B] [--agent A] [--caption C|""] [--root <folder>]
                 [--text T|-] [--file note.md] [--style title|note] [--size desktop|…|s|m|l|xl|xxl]
  freym note <node-id> "text"         a short remark of the agent on a node (--by NAME: who writes it)
  freym move <id> [<id> …] --under ID
                                      these nodes become one row under the row of ID; what lies there moves down
  freym rm <id> [<id> …]              take nodes off the board (their files stay)
  freym link <id> [<id> …]            the link of each node: it opens the right page with the node in view
  freym list [--page P]               the nodes
  freym layout --page P [--round ID]  a compact layout for a long page (only a plan; --json for the positions)

Settings nodes
  freym settings [on|off]             say if agents may add settings nodes in this project by themselves
  freym settings check <file.html>    check the settings block of a page
  freym settings add <id> [<id> …]    a settings node for that page, wired to it; more ids: one node changes all of
                                      those pages; a settings node among the ids takes the other pages
  freym settings unwire <page id> …   take pages off their settings node (the nodes stay)

Pages
  freym pages                         the pages of the board
  freym page add "Title" [--id slug]
  freym page set <id> [--title T] [--index N] [--archive|--unarchive]
  freym page rm <id> [--nodes]        remove a page; --nodes: with its nodes (files stay)
  freym open [id]                     open the canvas, at one node

Comments
  freym comments [--all] [--watch] [--page P] [--drafts]
                                      the open comments that were sent (--all: closed ones too; --drafts: not sent yet)
  freym watch [--page P] [--skip-taken]
                                      print each comment as it comes (= freym comments --watch)
  freym watch --once [--page P]       print what waits now, and end
  freym hold <comment-id> [<id> …] --as NAME
                                      take comments before you work on them: the canvas shows NAME
                                      (exit 7 = another agent has it or its node)
  freym progress <id> ["what happens now"] [--pct 40] [--step 2/5] [--plan "✓ A | → B | C"]
                                      a line, a bar and a checklist on a comment (c_…), a task (t_…) or a placeholder
                                      (n_…); --steps '<json>': the checklist as [{"title": "…", "status": "…"}]
  freym reply <comment-id> <text> [--keep-open|--close] [--by NAME]
                                      answer a comment and close it (--keep-open: a question for the user)

Other
  freym agent-help                    the rules for a coding agent
  freym version                       the version and build
  freym help [command]

On the canvas: V move, T text, P pen (on a node: a mark for a comment; on the canvas: a sketch), I image (or drop image
files, or ⌘V a copied picture: they go to freym/uploads/), C comment, Shift+1 fit. Enter sends a comment at once,
⌥Enter keeps it for «Send», which sends the kept ones together.
Without --page a new node goes to the page that is open in the canvas, else to the first page.
Every command accepts --json and --help (-h). Exit codes: 0 ok, 1 usage, 2 not found, 3 lock or IO, 7 another agent
has it.`;

/** How many letters to change, add or take out to make one word from the other. */
export function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
