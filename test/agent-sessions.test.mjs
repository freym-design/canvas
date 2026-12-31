// Tests for pinned Board lane vs isolated `+` task sessions, auto-parallel subagents prompt rule,
// strict comment-vs-task routing, tab closing, and filtering out unrelated external Claude tabs.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { invalidateProviderCache, stopAllDetectProcesses } from "../dist/agent-detect.js";
import { buildBoardSystemPrompt } from "../dist/agent-runner.js";
import { trustProject } from "../dist/agent-trust.js";
import { addComment, readComments } from "../dist/comments.js";
import { initBoard, readBoard } from "../dist/store.js";
import { runServer } from "../dist/server.js";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeBin(dir, name, jsBody) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!${process.execPath}\n${jsBody}\n`, { mode: 0o755 });
  return file;
}

function reqJson(port, host, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const r = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: urlPath,
        headers: {
          Host: host,
          "Sec-Fetch-Site": "same-origin",
          Origin: `http://${host}`,
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode, text: data });
          }
        });
      },
    );
    r.on("error", reject);
    if (payload) r.write(payload);
    r.end();
  });
}


test("Board lane and isolated `+` task tabs stay strictly separated, auto-title, and close cleanly", async () => {
  const home = makeTempDir("freym-sess-home-");
  const proj = makeTempDir("freym-sess-proj-");
  const bins = makeTempDir("freym-sess-bins-");
  const logFile = path.join(home, "turns.ndjson");

  const fakeClaude = writeFakeBin(
    bins,
    "claude",
    `
    const fs = require("fs");
    const args = process.argv.slice(2);
    if (args.includes("--version")) { console.log("2.1.358 (Claude Code)"); process.exit(0); }
    if (args[0] === "auth" && args[1] === "status") { console.log(JSON.stringify({ loggedIn: true, subscriptionType: "max" })); process.exit(0); }
    if (args[0] === "agents") { console.log("[]"); process.exit(0); }
    if (args.includes("-p")) {
      const spIdx = args.indexOf("--append-system-prompt");
      const role = spIdx >= 0 && args[spIdx + 1].includes("isolated from board comments") ? "task" : "board";
      const pid = process.pid;
      process.stdin.setEncoding("utf8");
      let buf = "";
      process.stdin.on("data", (d) => {
        buf += d;
        for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const m = JSON.parse(line);
          if (m.type === "control_request") {
            console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } }));
          } else if (m.type === "user") {
            const txt = m.message?.content?.[0]?.text ?? "";
            fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ pid, role, txt }) + "\\n");
            console.log(JSON.stringify({ type: "assistant", message: { id: "m-" + Date.now(), model: "claude-opus-5-6", content: [{ type: "text", text: role + " reply" }] } }));
            console.log(JSON.stringify({ type: "result", is_error: false }));
          }
        }
      });
    }
    `,
  );

  const prev = {
    BOARD_HOME: process.env.BOARD_HOME,
    FREYM_CLAUDE_BIN: process.env.FREYM_CLAUDE_BIN,
    FREYM_CODEX_BIN: process.env.FREYM_CODEX_BIN,
    FREYM_AGY_BIN: process.env.FREYM_AGY_BIN,
  };
  process.env.BOARD_HOME = home;
  process.env.FREYM_CLAUDE_BIN = fakeClaude;
  process.env.FREYM_CODEX_BIN = "none";
  process.env.FREYM_AGY_BIN = "none";
  invalidateProviderCache();

  initBoard(proj);
  trustProject(proj, "bypass");
  const srv = await runServer({ port: 0, register: proj });
  const slug = path.basename(proj).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const host = `${slug}.localhost:${srv.port}`;
  const firstPage = readBoard(proj).pages[0].id;

  try {
    // 1. Create an isolated `+` task session
    const created = await reqJson(srv.port, host, "POST", "/api/agents/sessions/new", { provider: "claude" });
    assert.equal(created.status, 200);
    assert.equal(created.json.ok, true);
    const taskSid = created.json.session.id;
    assert.equal(created.json.session.role, "task");

    // 2. Send a board comment — must route strictly to the Board lane, NEVER to the `+` task session!
    const c = await addComment(proj, null, "Fix hero spacing on canvas", "you", { send: true, page: firstPage, pin: { x: 10, y: 10 } });
    const dBoard = await reqJson(srv.port, host, "POST", "/api/agents/dispatch", { provider: "claude", commentIds: [c.id] });
    assert.equal(dBoard.status, 200);
    assert.notEqual(dBoard.json.sessionId, taskSid);

    // 3. Send a focused message explicitly to the `+` task session — must NOT create a board comment and must auto-title the tab!
    const beforeComments = readComments(proj).comments.length;
    const dTask = await reqJson(srv.port, host, "POST", "/api/agents/dispatch", {
      provider: "claude",
      sessionId: taskSid,
      text: "Design the new sign up form",
      page: firstPage,
    });
    assert.equal(dTask.status, 200);
    assert.equal(dTask.json.sessionId, taskSid);
    assert.equal(dTask.json.role, "task");
    assert.equal(readComments(proj).comments.length, beforeComments, "task-tab messages must never create board comments");

    // 4. Verify sessions list has 1 Board tab + 1 auto-titled task tab
    const listed = await reqJson(srv.port, host, "GET", "/api/agents/sessions");
    assert.equal(listed.status, 200);
    const boardSess = listed.json.sessions.find((s) => s.role === "board");
    const taskSess = listed.json.sessions.find((s) => s.id === taskSid);
    assert.equal(boardSess?.title, "Board");
    assert.equal(taskSess?.title, "Design the new sign up form");

    await new Promise((r) => setTimeout(r, 150));
    const turns = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const boardTurn = turns.find((t) => t.role === "board");
    const taskTurn = turns.find((t) => t.role === "task");
    assert.ok(boardTurn && boardTurn.txt.includes("Fix hero spacing on canvas"));
    assert.ok(taskTurn && taskTurn.txt.includes("Design the new sign up form"));
    assert.notEqual(boardTurn.pid, taskTurn.pid, "Board and + task sessions must run in separate isolated processes");
    assert.equal(taskTurn.txt.includes("Handoff from"), false, "Isolated + task sessions must not inherit board handoff chatter");

    // 5. Close the `+` task session cleanly
    const closed = await reqJson(srv.port, host, "POST", "/api/agents/sessions/close", { sessionId: taskSid });
    assert.equal(closed.status, 200);
    const afterClose = await reqJson(srv.port, host, "GET", "/api/agents/sessions");
    assert.equal(afterClose.json.sessions.some((s) => s.id === taskSid), false);
    assert.equal(afterClose.json.sessions.some((s) => s.role === "board"), true);
  } finally {
    await srv.close();
    stopAllDetectProcesses();
    invalidateProviderCache();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
    fs.rmSync(bins, { recursive: true, force: true });
  }
});
