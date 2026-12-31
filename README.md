# freym

A canvas for the pages your coding agent makes. The agent writes HTML files and puts them on the board with one
command. You see them side by side, live. You comment on the exact place, draw on it, or move a slider. The agent
reads that and changes the file.

![A freym board with an HTML page, its settings, a comment on the page and a note](docs/canvas.png)

It runs on your computer and nowhere else. The board is a JSON file in your project. There is no account, and freym
connects to nothing outside. Two things do, and only when you use them: your coding agent talks to its own service, and
the «Install» button of the sidebar downloads an agent from its maker.

This is the basic, open version. The Mac app with more in it is at [freym.design](https://freym.design).

## Install

You need Node 22 or newer and Google Chrome (freym makes the pictures of your pages with it).

```bash
npm install -g freym-design    # the command is `freym`
```

The same line brings the newest version. If you have the `freym` command from freym.design, npm stops with `EEXIST`:
you do not need this one then.

## First run

```bash
cd ~/my-project
freym init                     # makes .board/board.json, and a short pointer in CLAUDE.md and AGENTS.md
freym serve --open             # opens the canvas: one local server for all your projects
freym add pages/hero.html      # one of your pages, on the canvas
freym text "Hero options"      # a title
```

`freym help` lists every command.

## You and your agent

1. Your agent reads `freym agent-help`: the rules come from the command, so your project holds only a pointer.
2. You press `C`, click a place on a page, write, and press Enter. Or you draw with `P`. Or you write a task in the
   field at the bottom.
3. The agent runs `freym watch`. It prints each comment with the file, the element under the pin and a picture. The
   agent takes it (`freym hold`), changes the file and answers (`freym reply`).
4. Or you start the agent from the canvas: the sidebar runs the Claude Code, Codex or Antigravity that is installed on
   your computer, with your own plan, and shows what it does.

## What is in it

- An endless canvas with pages and folders: HTML files, local addresses, images, videos, Markdown notes, titles.
- A drawing engine in WebGL that keeps large boards fast.
- Comments, pins and a pen. A comment knows the element, the scroll position and the state of the page.
- An Edit tool: change the words of a page, or move and resize its parts, with your own hands. It writes to the file.
- Settings nodes: sliders, switches and colours for a page, declared in the page itself. «Make default» writes the
  values into the file.
- An agent sidebar for the coding agents that you have.

## Build it from the source

```bash
git clone https://github.com/freym-design/canvas.git freym
cd freym
npm ci
npm run build          # the command (dist/) and the canvas (ui-dist/)
npm link               # the `freym` command now runs this folder
```

```bash
npm run typecheck
npm test
```

- `src/`: the command and the local server. `src/cli.ts` is the start, `apply()` in `src/store.ts` is the only writer
  of the board file, `src/server.ts` is the server.
- `ui/`: the canvas, in React and React Flow. `ui/App.tsx` is the root, `ui/gpuEngine.ts` is the drawing engine.
- `test/`: `node --test`, with no test framework.

## Platforms

freym is made and tested on macOS. The tests also run on Linux, but a failure there does not block yet. Nobody tried
Windows. A pull request that helps there is very welcome.

## Contribute

Bug reports, ideas and pull requests are welcome, small ones too. Start with [CONTRIBUTING.md](CONTRIBUTING.md) and the
[code of conduct](CODE_OF_CONDUCT.md). A security problem goes to [SECURITY.md](SECURITY.md), not to a public issue.
If freym is useful to you, a star helps other people to find it.

## Licence

[Apache-2.0](LICENSE). Fonts, marks and other parts with their own licences: [NOTICE](NOTICE). The name «freym» and
its logo are not part of the licence: [TRADEMARKS.md](TRADEMARKS.md).
