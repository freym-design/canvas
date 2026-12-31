# Contributing to freym

Thank you for your help. Small, clear pull requests are the easiest to review. For a large change,
open an issue first and say what you want to build and why.

## Set up

Clone your fork, then `npm ci` and `npm run build`, as in the README («Build it from the source»). `npm link` is
optional: with it, the `freym` command runs this checkout.

Node 22.18 or newer: some tests load TypeScript files directly. macOS is the main platform (see README
«Platforms»).

While you develop, keep your own boards safe: use a temporary freym home and project.

```bash
export BOARD_HOME=$(mktemp -d)        # the server registry, logs and caches go here
mkdir /tmp/try && cd /tmp/try && freym init && freym serve --port 0 --open
```

## Check your change

```bash
npm run typecheck
npm run build
node --test test/*.test.mjs                 # all tests
node --test test/edit.test.mjs              # one file
```

- Every test makes its own temporary project, sets `BOARD_HOME` to a temporary folder and starts its
  server with `--port 0`. Never point a test at your real home or at port 4470.
- A test that needs Chrome, `sips` (macOS) or `ffmpeg` must skip with a reason when the tool is missing
  (`{ skip: !hasChrome && "no Chrome" }`).
- A test never calls an online service. freym itself does not call one either: please keep it so.
- Add a test for each fix and each new behaviour.

## Rules of the code

- `src/store.ts` `apply()` is the only writer of `.board/board.json` (a lock and an atomic rename). The
  canvas sends one operation at a time; never add a save of the whole board from the canvas.
- One new command = its own module in `src/` + one `case` in `src/cli.ts` + one help line.
- The rules for agents live only in `freym agent-help` (`src/agent-help.ts`). `freym init` writes only a
  pointer into a project's agent file: never copy rules into projects.
- Write a node's file in place; never write a new file and rename it over the old one (a watcher and a
  live page follow the file).
- Canvas speed: a node never reads the live zoom (`useStore((s) => s.transform[2])` renders every node
  on every zoom frame). The zoom goes through the CSS variables of `ui/zoomVars.tsx`.
- Minimal by intent: add an element only when it clearly earns its place.

If the code does not say the reason for something, ask in an issue.

## Look and feel of the canvas

- Neutral greys (canvas `#fafafa`, hairline `#e6e6e6`), white floating panels with a very soft shadow,
  pills, one coral accent `#d97757` used rarely.
- The chrome uses the `--chrome-font` token (Inter), never a font name in a rule. Notes and captions use
  Paper Mono. No negative letter-spacing.
- Outline icons from `ui/icons` only. No stock icon set as decoration, no emojis in the UI.
- Colour tokens are named by their job (`--text`, `--surface`, `--accent-text`), not by a mood.

## Words

Comments, docs and messages: plain, short sentences, one idea each. Say what a thing does and why.
A comment may say what was checked and what was not.

## Sign your commits (DCO)

We use the [Developer Certificate of Origin 1.1](https://developercertificate.org/) instead of a CLA.
By signing off, you state that you wrote the change or have the right to submit it under the project's
licence (Apache-2.0). Add the line to each commit:

```bash
git commit -s -m "Say what the change does"
# adds: Signed-off-by: Your Name <you@example.com>
```

A pull request whose commits are not signed off cannot be merged.

## Pull requests

- One topic per pull request. Say what changed, why, and how you checked it (and what you did not).
- CI runs the typecheck, the build and the tests on macOS and Linux with Node 22. On macOS
  all three must pass. On Linux the tests report only, until they are known to pass there.
  The tests in a real Chrome report only too: the small machines of GitHub are too slow for some of them. Run them on
  your own computer: `node --test --test-concurrency=1 $(grep -l openTab test/*.test.mjs)`.
- Do not commit generated folders (`dist/`, `ui-dist/`), keys or files from your own boards.
