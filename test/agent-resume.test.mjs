// End-to-end tests for persistent managed agent sessions across Freym restarts:
//   - Tab + transcript + vendorSessionId persistence outside the project (~/.board/managed-sessions/)
//   - Graceful interrupt on server close + automatic resume of busy sessions on reboot (with held comments!)
//   - Lazy wake (0 processes spawned for idle tabs until next message)
//   - Native resume for Claude (--resume), Codex (thread/resume), and Antigravity (session/resume + session/load fallback)
//   - Transparent fallback to compact transcript digest when upstream CLI rejects a deleted session ID
//   - Closed tabs stay closed; stale busy sessions (> auto-resume window) stay idle without burning tokens
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { invalidateProviderCache, stopAllDetectProcesses } from "../dist/agent-detect.js";
import { persistedSessionsPath, readPersistedSessions, writePersistedSessions } from "../dist/agent-session-store.js";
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

async function waitUntil(fn, timeoutMs = 6000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 60));
  }
  return null;
}

test("Claude busy Board tab auto-resumes with --resume & held comments while idle task tab wakes lazily", async () => {
  const home = makeTempDir("freym-res-home-");
  const proj = makeTempDir("freym-res-proj-");
  const bins = makeTempDir("freym-res-bins-");
  const logFile = path.join(home, "claude-events.ndjson");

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
      const rIdx = args.indexOf("--resume");
      const resumedFrom = rIdx >= 0 ? args[rIdx + 1] : null;
      const spIdx = args.indexOf("--append-system-prompt");
      const role = spIdx >= 0 && args[spIdx + 1].includes("isolated from board comments") ? "task" : "board";
      const sid = resumedFrom || ("cl-" + role + "-" + process.pid);
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: "spawn", role, resumedFrom, sid }) + "\\n");
      console.log(JSON.stringify({ type: "system", subtype: "init", model: "claude-opus-5-6", session_id: sid }));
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
            fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: "turn", role, resumedFrom, sid, txt }) + "\\n");
            if (txt.includes("HANG_FOREVER")) {
              // Stay busy without emitting result so we simulate an active mid-turn restart!
              console.log(JSON.stringify({ type: "assistant", session_id: sid, message: { id: "m-busy", model: "claude-opus-5-6", content: [{ type: "text", text: "Working on it…" }] } }));
            } else {
              console.log(JSON.stringify({ type: "assistant", session_id: sid, message: { id: "m-" + Date.now(), model: "claude-opus-5-6", content: [{ type: "text", text: "Done (" + (resumedFrom ? "resumed:" + resumedFrom : "fresh") + ")" }] } }));
              console.log(JSON.stringify({ type: "result", session_id: sid, is_error: false }));
            }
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
  const slug = path.basename(proj).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const firstPage = readBoard(proj).pages[0].id;

  let srv1 = await runServer({ port: 0, register: proj });
  let srv2 = null;
  let srv3 = null;
  try {
    const host1 = `${slug}.localhost:${srv1.port}`;

    // 1. Create an idle `+` task tab and run 1 completed turn
    const created = await reqJson(srv1.port, host1, "POST", "/api/agents/sessions/new", { provider: "claude" });
    assert.equal(created.status, 200);
    const taskSid = created.json.session.id;
    await reqJson(srv1.port, host1, "POST", "/api/agents/dispatch", {
      provider: "claude",
      sessionId: taskSid,
      text: "Design pricing comparison table",
    });
    const taskReady = await waitUntil(async () => {
      const st = await reqJson(srv1.port, host1, "GET", `/api/agents/stream?id=${encodeURIComponent(taskSid)}&since=0`);
      return st.json.state === "idle" && st.json.items.some((i) => i.kind === "say" && i.text?.includes("Done (fresh)"));
    });
    assert.ok(taskReady, "task tab should finish its first turn");

    // 2. Dispatch a board comment that stays BUSY mid-turn
    const c = await addComment(proj, null, "HANG_FOREVER fix the header spacing", "you", { send: true, page: firstPage, pin: { x: 12, y: 18 } });
    const dBoard = await reqJson(srv1.port, host1, "POST", "/api/agents/dispatch", { provider: "claude", commentIds: [c.id] });
    assert.equal(dBoard.status, 200);
    const boardSid = dBoard.json.sessionId;
    const boardBusy = await waitUntil(async () => {
      const st = await reqJson(srv1.port, host1, "GET", `/api/agents/stream?id=${encodeURIComponent(boardSid)}&since=0`);
      return st.json.state === "busy" && st.json.items.some((i) => i.kind === "say" && i.text?.includes("Working on it"));
    });
    assert.ok(boardBusy, "board tab should be mid-turn busy");

    // 3. Gracefully shut down server #1 while Board tab is BUSY and Task tab is IDLE
    await srv1.close();
    srv1 = null;

    // Verify persisted snapshot on disk outside project dir
    const saved = readPersistedSessions(proj);
    assert.ok(saved, "persisted session file must exist");
    assert.equal(saved.sessions.length, 2);
    const savedBoard = saved.sessions.find((s) => s.id === boardSid);
    const savedTask = saved.sessions.find((s) => s.id === taskSid);
    assert.equal(savedBoard?.wasBusy, true);
    assert.ok(savedBoard?.vendorSessionId?.startsWith("cl-board-"));
    assert.deepEqual(savedBoard?.heldCommentIds, [c.id]);
    assert.equal(savedTask?.wasBusy, undefined);
    assert.equal(savedTask?.title, "Design pricing comparison table");
    assert.ok(savedTask?.vendorSessionId?.startsWith("cl-task-"));

    // Clear log before starting server #2 so we can verify EXACT spawns on boot
    fs.writeFileSync(logFile, "");

    // 4. Start server #2 (simulating Freym.app restart/update)
    srv2 = await runServer({ port: 0, register: proj });
    const host2 = `${slug}.localhost:${srv2.port}`;

    // Both tabs must immediately appear with identical IDs and restored transcripts!
    const sessRes = await reqJson(srv2.port, host2, "GET", "/api/agents/sessions");
    assert.equal(sessRes.status, 200);
    assert.ok(sessRes.json.sessions.some((s) => s.id === boardSid));
    const restoredTask = sessRes.json.sessions.find((s) => s.id === taskSid);
    assert.equal(restoredTask?.title, "Design pricing comparison table");

    // Wait for Board tab to automatically resume and finish its continuation turn!
    const resumedDone = await waitUntil(async () => {
      const st = await reqJson(srv2.port, host2, "GET", `/api/agents/stream?id=${encodeURIComponent(boardSid)}&since=0`);
      return st.json.items.some((i) => i.kind === "say" && i.text?.includes(`resumed:${savedBoard.vendorSessionId}`));
    });
    assert.ok(resumedDone, "busy Board tab must auto-resume with --resume <vendorSessionId>");

    const boardStreamAfter = await reqJson(srv2.port, host2, "GET", `/api/agents/stream?id=${encodeURIComponent(boardSid)}&since=0`);
    assert.ok(boardStreamAfter.json.items.some((i) => i.kind === "note" && i.text?.includes("Resumed automatically")));

    // Verify comment was re-held & referenced in continuation prompt
    const eventsAfterBoot = fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const autoTurn = eventsAfterBoot.find((e) => e.event === "turn" && e.role === "board");
    assert.equal(autoTurn?.resumedFrom, savedBoard.vendorSessionId);
    assert.ok(autoTurn?.txt.includes(c.id), "continuation prompt must list still-open held comment id");
    const cAfter = readComments(proj).comments.find((x) => x.id === c.id);
    assert.equal(cAfter?.lead?.session, boardSid, "open board comment must stay held under resumed session");

    // Idle task tab must NOT have spawned at boot (lazy wake!)
    assert.equal(eventsAfterBoot.some((e) => e.role === "task"), false, "idle task tab must stay dormant until user writes");

    // Restored transcript of idle task tab is already readable before wake
    const taskStreamBefore = await reqJson(srv2.port, host2, "GET", `/api/agents/stream?id=${encodeURIComponent(taskSid)}&since=0`);
    assert.ok(taskStreamBefore.json.items.some((i) => i.kind === "say" && i.text?.includes("Done (fresh)")));

    // Sending a follow-up to the idle task tab wakes it with --resume <savedTask.vendorSessionId>!
    const dTask2 = await reqJson(srv2.port, host2, "POST", "/api/agents/dispatch", {
      provider: "claude",
      sessionId: taskSid,
      text: "Add annual toggle",
    });
    assert.equal(dTask2.status, 200);
    const taskWoken = await waitUntil(async () => {
      const st = await reqJson(srv2.port, host2, "GET", `/api/agents/stream?id=${encodeURIComponent(taskSid)}&since=0`);
      return st.json.items.some((i) => i.kind === "say" && i.text?.includes(`resumed:${savedTask.vendorSessionId}`));
    });
    assert.ok(taskWoken, "idle task tab must wake with native --resume on next turn");

    // 5. Closing the task tab must persist its deletion across server #3!
    const closed = await reqJson(srv2.port, host2, "POST", "/api/agents/sessions/close", { sessionId: taskSid });
    assert.equal(closed.status, 200);
    await srv2.close();
    srv2 = null;

    srv3 = await runServer({ port: 0, register: proj });
    const host3 = `${slug}.localhost:${srv3.port}`;
    const sess3 = await reqJson(srv3.port, host3, "GET", "/api/agents/sessions");
    assert.equal(sess3.json.sessions.some((s) => s.id === taskSid), false, "closed tab must not return after restart");
    assert.equal(sess3.json.sessions.some((s) => s.id === boardSid), true, "board tab must remain persisted");
  } finally {
    if (srv1) await srv1.close();
    if (srv2) await srv2.close();
    if (srv3) await srv3.close();
    stopAllDetectProcesses();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    invalidateProviderCache();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
    fs.rmSync(bins, { recursive: true, force: true });
  }
});

test("Codex thread/resume, Antigravity session/load fallback, Claude bad-resume fallback, and stale busy guard", async () => {
  const home = makeTempDir("freym-res2-home-");
  const proj = makeTempDir("freym-res2-proj-");
  const bins = makeTempDir("freym-res2-bins-");
  const logFile = path.join(home, "all-events.ndjson");

  // Fake Claude rejects "--resume dead-session-id" once, then succeeds on fresh retry!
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
      const rIdx = args.indexOf("--resume");
      const resumedFrom = rIdx >= 0 ? args[rIdx + 1] : null;
      process.stdin.setEncoding("utf8");
      let buf = "";
      process.stdin.on("data", (d) => {
        buf += d;
        for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const m = JSON.parse(line);
          if (m.type !== "user") continue;
          const txt = m.message?.content?.[0]?.text ?? "";
          fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ p: "claude", resumedFrom, txt }) + "\\n");
          if (resumedFrom === "dead-session-id") {
            console.error("No conversation found with session ID: dead-session-id");
            console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, session_id: "dead-session-id" }));
            process.exit(1);
          }
          console.log(JSON.stringify({ type: "assistant", session_id: "fresh-cl-99", message: { id: "m1", model: "claude-opus-5-6", content: [{ type: "text", text: "Recovered ok" }] } }));
          console.log(JSON.stringify({ type: "result", session_id: "fresh-cl-99", is_error: false }));
        }
      });
    }
    `,
  );

  // Fake Codex supports thread/resume
  const fakeCodex = writeFakeBin(
    bins,
    "codex",
    `
    const fs = require("fs");
    const args = process.argv.slice(2);
    if (args.includes("--version")) { console.log("codex-cli 0.177.4"); process.exit(0); }
    if (args[0] === "app-server") {
      process.stdin.setEncoding("utf8");
      let buf = "";
      const out = (o) => console.log(JSON.stringify(o));
      process.stdin.on("data", (d) => {
        buf += d;
        for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const m = JSON.parse(line);
          if (m.method === "initialize") out({ id: m.id, result: { userAgent: "fake-codex" } });
          else if (m.method === "account/read") out({ id: m.id, result: { account: { type: "chatgpt", planType: "plus" } } });
          else if (m.method === "account/rateLimits/read") out({ id: m.id, result: { rateLimits: { primary: { usedPercent: 10 } } } });
          else if (m.method === "model/list") out({ id: m.id, result: { data: [] } });
          else if (m.method === "thread/resume") {
            fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ p: "codex", method: "thread/resume", threadId: m.params?.threadId }) + "\\n");
            out({ id: m.id, result: { thread: { id: m.params?.threadId }, model: "gpt-6.3-astra" } });
          } else if (m.method === "thread/start") {
            out({ id: m.id, result: { thread: { id: "thr_fresh" }, model: "gpt-6.3-astra" } });
          } else if (m.method === "turn/start") {
            out({ id: m.id, result: { turn: { id: "t1" } } });
            out({ method: "item/agentMessage/delta", params: { itemId: "it1", delta: "Codex resumed " + m.params?.threadId } });
            out({ method: "turn/completed", params: { turn: { id: "t1", status: "completed" } } });
          }
        }
      });
    }
    `,
  );

  // Fake Antigravity fails session/resume, succeeds via session/load while replaying an old chunk (which must be suppressed!)
  const fakeAgy = writeFakeBin(
    bins,
    "agy",
    `
    const fs = require("fs");
    const args = process.argv.slice(2);
    if (args.includes("--version")) { console.log("1.6.6"); process.exit(0); }
    if (args[0] === "usage") { console.log(JSON.stringify({ status: "SUCCESS", response: "Gemini\\tLimit\\t95%\\t2026-12-30T15:00:00Z" })); process.exit(0); }
    if (args[0] === "acp") {
      process.stdin.setEncoding("utf8");
      let buf = "";
      const out = (o) => console.log(JSON.stringify(o));
      process.stdin.on("data", (d) => {
        buf += d;
        for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const m = JSON.parse(line);
          if (m.method === "initialize") out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
          else if (m.method === "session/resume") out({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not supported" } });
          else if (m.method === "session/load") {
            fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ p: "agy", method: "session/load", sessionId: m.params?.sessionId }) + "\\n");
            // Emit a replay notification during load — adapter must suppress it!
            out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "DUPLICATE_REPLAY" } } } });
            out({ jsonrpc: "2.0", id: m.id, result: { sessionId: m.params?.sessionId } });
          } else if (m.method === "session/prompt") {
            out({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "Agy resumed " + m.params?.sessionId } } } });
            out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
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
    FREYM_AUTO_RESUME_WINDOW_MS: process.env.FREYM_AUTO_RESUME_WINDOW_MS,
  };
  process.env.BOARD_HOME = home;
  process.env.FREYM_CLAUDE_BIN = fakeClaude;
  process.env.FREYM_CODEX_BIN = fakeCodex;
  process.env.FREYM_AGY_BIN = fakeAgy;
  // Set auto-resume window to 0 ms to also verify stale wasBusy does NOT auto-spawn!
  process.env.FREYM_AUTO_RESUME_WINDOW_MS = "0";
  invalidateProviderCache();

  initBoard(proj);
  trustProject(proj, "bypass");
  const slug = path.basename(proj).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const oldAt = new Date(Date.now() - 60_000).toISOString();

  // Seed persisted sessions for all 3 providers before booting server
  writePersistedSessions(proj, [
    {
      id: "managed:claude:task_dead01",
      provider: "claude",
      role: "task",
      title: "Dead resume fallback",
      permissionMode: "bypass",
      createdAt: oldAt,
      lastAt: oldAt,
      vendorSessionId: "dead-session-id",
      wasBusy: true, // stale because window=0 → must NOT auto-spawn!
      items: [
        { id: "you-1", at: oldAt, rev: 1, kind: "you", text: "Remember our color token #171717" },
        { id: "say-2", at: oldAt, rev: 2, kind: "say", text: "Got it, primary ink is #171717." },
      ],
    },
    {
      id: "managed:codex:task_cdx001",
      provider: "codex",
      role: "task",
      title: "Codex thread",
      permissionMode: "bypass",
      createdAt: oldAt,
      lastAt: oldAt,
      vendorSessionId: "thr_saved_777",
      items: [{ id: "you-1", at: oldAt, rev: 1, kind: "you", text: "Earlier codex prompt" }],
    },
    {
      id: "managed:antigravity:task_agy001",
      provider: "antigravity",
      role: "task",
      title: "Antigravity thread",
      permissionMode: "bypass",
      createdAt: oldAt,
      lastAt: oldAt,
      vendorSessionId: "acp_saved_888",
      items: [{ id: "you-1", at: oldAt, rev: 1, kind: "you", text: "Earlier agy prompt" }],
    },
  ]);
  // Backdate updatedAt so ageMs > 0
  const pFile = persistedSessionsPath(proj);
  const raw = JSON.parse(fs.readFileSync(pFile, "utf8"));
  raw.updatedAt = new Date(Date.now() - 10_000).toISOString();
  fs.writeFileSync(pFile, JSON.stringify(raw, null, 2));

  const srv = await runServer({ port: 0, register: proj });
  const host = `${slug}.localhost:${srv.port}`;
  try {
    // Wait briefly and confirm stale wasBusy did NOT auto-spawn anything
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(fs.existsSync(logFile), false, "stale wasBusy session must stay dormant and not auto-spawn");
    const clStale = await reqJson(srv.port, host, "GET", "/api/agents/stream?id=managed:claude:task_dead01&since=0");
    assert.ok(clStale.json.items.some((i) => i.kind === "note" && i.text?.includes("send a message to continue")));

    // 1. Wake Claude with dead vendorSessionId -> must transparently fallback with compact summary and zero duplicate user bubbles!
    const dCl = await reqJson(srv.port, host, "POST", "/api/agents/dispatch", {
      provider: "claude",
      sessionId: "managed:claude:task_dead01",
      text: "What was our primary ink?",
    });
    assert.equal(dCl.status, 200, `Claude dispatch failed: ${JSON.stringify(dCl.json)}`);
    const clOk = await waitUntil(async () => {
      const st = await reqJson(srv.port, host, "GET", "/api/agents/stream?id=managed:claude:task_dead01&since=0");
      return st.json.items.some((i) => i.kind === "say" && i.text?.includes("Recovered ok"));
    });
    assert.ok(clOk, "Claude must fall back to fresh session cleanly");
    const clStream = await reqJson(srv.port, host, "GET", "/api/agents/stream?id=managed:claude:task_dead01&since=0");
    assert.equal(clStream.json.items.filter((i) => i.kind === "you" && i.text?.includes("What was our primary ink?")).length, 1, "no duplicate user bubble on retry");

    // 2. Wake Codex -> must use thread/resume with thr_saved_777
    const dCdx = await reqJson(srv.port, host, "POST", "/api/agents/dispatch", {
      provider: "codex",
      sessionId: "managed:codex:task_cdx001",
      text: "Continue codex",
    });
    assert.equal(dCdx.status, 200, `Codex dispatch failed: ${JSON.stringify(dCdx.json)}`);
    const cdxOk = await waitUntil(async () => {
      const st = await reqJson(srv.port, host, "GET", "/api/agents/stream?id=managed:codex:task_cdx001&since=0");
      return st.json.items.some((i) => i.kind === "say" && i.text?.includes("Codex resumed thr_saved_777"));
    });
    assert.ok(cdxOk, "Codex must wake with native thread/resume");

    // 3. Wake Antigravity -> must fall back from session/resume to session/load with replay suppression
    const dAgy = await reqJson(srv.port, host, "POST", "/api/agents/dispatch", {
      provider: "antigravity",
      sessionId: "managed:antigravity:task_agy001",
      text: "Continue agy",
    });
    assert.equal(dAgy.status, 200, `Agy dispatch failed: ${JSON.stringify(dAgy.json)}`);
    const agyOk = await waitUntil(async () => {
      const st = await reqJson(srv.port, host, "GET", "/api/agents/stream?id=managed:antigravity:task_agy001&since=0");
      return st.json.items.some((i) => i.kind === "say" && i.text?.includes("Agy resumed acp_saved_888"));
    });
    assert.ok(agyOk, "Antigravity must wake with session/load fallback");
    const agyStream = await reqJson(srv.port, host, "GET", "/api/agents/stream?id=managed:antigravity:task_agy001&since=0");
    assert.equal(agyStream.json.items.some((i) => i.text?.includes("DUPLICATE_REPLAY")), false, "session/load replay chunks must be suppressed");

    // Verify all fallback/resume protocol calls happened as expected
    const events = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.p === "claude" && e.resumedFrom === null && e.txt.includes("#171717")), "Claude fallback must pass compact digest");
    assert.ok(events.some((e) => e.p === "codex" && e.method === "thread/resume" && e.threadId === "thr_saved_777"));
    assert.ok(events.some((e) => e.p === "agy" && e.method === "session/load" && e.sessionId === "acp_saved_888"));
  } finally {
    await srv.close();
    stopAllDetectProcesses();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    invalidateProviderCache();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
    fs.rmSync(bins, { recursive: true, force: true });
  }
});
