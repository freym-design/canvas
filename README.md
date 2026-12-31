# freym

[![npm](https://img.shields.io/npm/v/freym-design)](https://www.npmjs.com/package/freym-design)
[![ci](https://github.com/freym-design/canvas/actions/workflows/ci.yml/badge.svg)](https://github.com/freym-design/canvas/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/freym-design)](LICENSE)

A canvas for the pages your coding agent makes. The agent writes HTML files and puts them on the board with one
command. You see them side by side, live. You comment on the exact place, draw on it, or move a slider. The agent
reads that and changes the file.

![A comment on the map of a page: «Put the three harbours on this map». The agent takes it, three harbours appear on the page, and the comment shows the answer](docs/comment.gif)

It runs on your computer and nowhere else. The board is a JSON file in your project. There is no account, and freym
connects to nothing outside. Two things do, and only when you use them: your coding agent talks to its own service, and
the «Install» button of the sidebar downloads an agent from its maker.

This is the basic, open version. The Mac app with more in it is at [freym.design](https://freym.design). The
[docs](https://freym.design/docs) describe that full app, so some of what you read there is not in this version.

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

Your agent reads `freym agent-help`: the rules come from the command, so your project holds only a pointer.

You press `C`, click a place on a page, write, and press Enter. The pen in the comment, or `P`, draws on the page. Or
you write a task in the field at the bottom.

![A comment with a line drawn on the page: «Show the ferry route along this line», from Old harbour past North quay to Lighthouse](docs/pen.png)

The agent runs `freym watch`. It prints each comment with the file, the place and the element under the pin (the long
line is broken here to fit):

```
batch b_b4bc1d · 1 comment: c_b017fd (answer each with freym reply)
c_b017fd  on "Hero" (pages/hero.html, node n_69d524): Make this button wider
  · pin: x 170 y 398 px of the whole page → .board/context/c_b017fd/crop.png
    (the dot is the exact point, the thin frame is the element under it;
    wider: .board/context/c_b017fd/mark.png)
  · element: body > main > div:nth-of-type(1) > a "See departures"
```

This is the `crop.png` of that comment:

<p><img src="docs/pin.png" width="420" alt="A part of the page: a dot on the button «See departures» and a thin frame around the button"></p>

The agent takes the comment (`freym hold`), changes the file and answers (`freym reply`).

Or you start the agent from the canvas. The sidebar runs the Claude Code, Codex or Antigravity that is installed on
your computer, with your own plan, and shows what it does.

![The sidebar beside the page: the task, the steps of the agent, the lines that it changed in landing.html, and its answer](docs/sidebar.png)

## What is in it

- An endless canvas with pages and folders: HTML files, local addresses, images, videos, Markdown notes, titles.
- A drawing engine in WebGL that keeps large boards fast.
- Comments, pins and a pen. A comment knows the element, the scroll position and the state of the page.
- An Edit tool: change the words of a page, or move and resize its parts, with your own hands. It writes to the file.
- Settings nodes: sliders, switches and colours for a page, declared in the page itself. «Make default» writes the
  values into the file.
- An agent sidebar for the coding agents that you have.

### Settings for a page

![A settings node beside a page: the title grows with the slider, the text moves to the centre, and the map goes off and on](docs/settings.gif)

The page declares its controls, and its CSS reads them. This block goes in the `<head>`:

```html
<script type="application/freym-settings">
{ "params": {
  "size":   { "label": "Size", "type": "range", "min": 32, "max": 140, "step": 1,
              "default": 84, "var": "--size" },
  "accent": { "label": "Accent", "type": "color", "default": "#1f6f5c", "var": "--accent" },
  "map":    { "label": "Map", "type": "toggle", "default": true, "attr": "map" }
} }
</script>
<style>
  :root { --size: 84; --accent: #1f6f5c; }
  h1 { font-size: calc(var(--size) * 1px); }
  a { background: var(--accent); }
  [data-map="false"] .map { display: none; }
</style>
```

`freym add pages/hero.html --settings` puts the page on the board with its settings node.

### Changes with your own hands

Point at a page and press «Edit» above it. A double click changes the words, a drag moves a part. Undo gives the file
back as it was.

![The Edit tool on a page: the title gets new words, the button moves to the right, and Undo takes both back](docs/edit.gif)

### Keys

| Key | What it does |
| --- | --- |
| `V` `H` | Move, Hand |
| `T` `N` `P` `I` | Title, note, pen, image or video |
| `C` | Comment |
| `E` | Edit tool |
| `A` | Show or hide the task field |
| `Enter` | Send the comment |
| `⌥Enter` | Keep the comment, and send it later with the others |
| `Esc` | Close the comment, or leave the Edit tool |
| `⌘Z` `⇧⌘Z` | Undo, redo |
| `⌘C` `⌘V` | Copy and paste nodes |
| `Delete` | Take the selected nodes off the board (the files stay) |
| `⌘L` | Copy a link to the selected nodes |
| `⇧1` `⇧0` | Fit the page, 100% |
| `⌘\` | Hide or show the bars |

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
