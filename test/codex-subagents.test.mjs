// Regression tests for CodexAdapter multi-thread / subagent lifecycle (codex app-server JSON-RPC).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CodexAdapter } from "../dist/adapters/codex.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, fn, ms = 4000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) assert.fail(`not in ${ms} ms: ${what}`);
    await sleep(20);
  }
};

/** Writes a tiny executable fake `codex` binary that speaks `app-server` JSON-RPC over stdio. */
function writeFakeCodex(dir) {
  const bin = path.join(dir, "fake-codex");
  const script = `#!${process.execPath}
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let turnN = 0;

rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake-codex" } });
  }
  if (msg.method === "account/rateLimits/read") {
    return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
  if (msg.method === "thread/start") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-main" }, model: "gpt-5-codex" } });
  }
  if (msg.method === "turn/start") {
    turnN++;
    const turnId = "turn-main-" + turnN;
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });
    const text = (msg.params?.input?.[0]?.text) || "";
    if (text.includes("SCENARIO_SUBAGENTS")) {
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr-main", turn: { id: turnId } } });
      send({ jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: { threadId: "thr-main", turnId, tokenUsage: { last: { outputTokens: 200, totalTokens: 120000 } } } });
      // Spawn two child subagents
      send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "thr-sub-1", parentThreadId: "thr-main", agentNickname: "Registry Audit", status: { type: "active" } } } });
      send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "thr-sub-2", parentThreadId: "thr-main", agentNickname: "Checkout Check", status: { type: "active" } } } });
      send({ jsonrpc: "2.0", method: "item/started", params: { threadId: "thr-main", turnId, item: { type: "collabAgentToolCall", id: "col-1", tool: "spawnAgent", status: "inProgress", senderThreadId: "thr-main", receiverThreadIds: ["thr-sub-1"], prompt: "Audit 27 screens", agentsStates: { "thr-sub-1": { status: "running", message: null } } } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr-sub-1", turn: { id: "turn-s1" } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr-sub-2", turn: { id: "turn-s2" } } });
      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr-sub-1", turnId: "turn-s1", itemId: "m-s1", delta: "Subagent 1 report: 0 mismatches." } });
      send({ jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: { threadId: "thr-sub-1", turnId: "turn-s1", tokenUsage: { last: { outputTokens: 50, totalTokens: 46000 } } } });
      // Subagent 1 finishes early while main and subagent 2 keep running!
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-sub-1", turn: { id: "turn-s1", status: "completed" } } });
      }, 40);
      // Subagent 2 reports and finishes while main is still running
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr-sub-2", turnId: "turn-s2", itemId: "m-s2", delta: "Subagent 2 report: found 3 bugs." } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-sub-2", turn: { id: "turn-s2", status: "completed" } } });
      }, 140);
      // Main synthesizes and finishes last
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "item/completed", params: { threadId: "thr-main", turnId, item: { type: "collabAgentToolCall", id: "col-1", tool: "spawnAgent", status: "completed", senderThreadId: "thr-main", receiverThreadIds: ["thr-sub-1"], prompt: "Audit 27 screens", agentsStates: { "thr-sub-1": { status: "completed", message: null } } } } });
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr-main", turnId, itemId: "m-main", delta: "Parent fixed the 3 checkout transitions." } });
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-main", turn: { id: turnId, status: "completed" } } });
      }, 240);
    } else if (text.includes("SCENARIO_BG_SUB")) {
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr-main", turn: { id: turnId } } });
      send({ jsonrpc: "2.0", method: "thread/started", params: { thread: { id: "thr-bg", parentThreadId: "thr-main", agentNickname: "Background Worker", status: { type: "active" } } } });
      send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "thr-bg", turn: { id: "turn-bg" } } });
      // Main turn completes while background subagent is still running
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-main", turn: { id: turnId, status: "completed" } } });
      }, 40);
      // Background subagent finishes later
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-bg", turn: { id: "turn-bg", status: "completed" } } });
      }, 150);
      // Main auto-continues with streaming delta without turn/started, then completes
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: "thr-main", turnId: "turn-auto", itemId: "m-auto", delta: "Auto follow-up after background subagent." } });
      }, 220);
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: "thr-main", turn: { id: "turn-auto", status: "completed" } } });
      }, 310);
    }
  }
});
`;
  fs.writeFileSync(bin, script, { mode: 0o755 });
  return bin;
}

test("CodexAdapter keeps session busy while subagents complete and isolates subagent streams", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freym-codex-sub-"));
  const bin = writeFakeCodex(dir);
  const adapter = new CodexAdapter("managed:codex:test", dir, "bypass", {
    onApprovalRequest: () => "a1",
    onApprovalClear: () => {},
    onQuestionRequest: () => "q1",
    onQuestionClear: () => {},
    onRateLimit: () => {},
    onStateChange: () => {},
    log: () => {},
  });
  try {
    await adapter.start({ root: dir, bin, permissionMode: "bypass", systemPrompt: "test", env: process.env });
    await adapter.sendTurn({ text: "SCENARIO_SUBAGENTS" });

    // Wait for Subagent 1 to finish while main + Subagent 2 are still busy.
    await until("subagent 1 finished", () => adapter.getTeam().find((r) => r.sub === "thr-sub-1")?.state === "idle");
    assert.equal(adapter.getState(), "busy", "main session must stay busy when a subagent completes");
    assert.equal(adapter.getStream(0).state, "busy", "main stream must stay busy when a subagent completes");
    assert.equal(adapter.getTeam().filter((r) => r.state === "busy").length, 2, "Codex + subagent 2 still busy");
    // Main contextTokens must not be overwritten by subagent 1's 46k usage.
    assert.equal(adapter.getTeam()[0].context, 120000);
    // Subagent 1's text is in its own sub stream, not polluting main stream.
    assert.ok(adapter.getStream(0, "thr-sub-1").items.some((i) => i.text?.includes("Subagent 1 report")));
    assert.ok(!adapter.getStream(0).items.some((i) => i.text?.includes("Subagent 1 report")));

    // Wait for Subagent 2 to finish while main is still busy.
    await until("subagent 2 finished", () => adapter.getTeam().find((r) => r.sub === "thr-sub-2")?.state === "idle");
    assert.equal(adapter.getState(), "busy", "main session stays busy after all subagents finish until main completes");
    assert.ok(adapter.getStream(0, "thr-sub-2").items.some((i) => i.text?.includes("Subagent 2 report")));

    // Wait for main turn to complete.
    await until("main turn finished", () => adapter.getState() === "idle");
    assert.equal(adapter.getStream(0).state, "idle");
    assert.ok(adapter.getStream(0).items.some((i) => i.text?.includes("Parent fixed the 3 checkout transitions")));
    assert.ok(adapter.getStream(0).items.some((i) => i.kind === "tool" && i.sub === "thr-sub-1"));

    // Scenario 2: main finishes turn while background subagent is still running, then auto-continues.
    await adapter.sendTurn({ text: "SCENARIO_BG_SUB" });
    await until("background subagent active", () => adapter.getTeam().find((r) => r.sub === "thr-bg")?.state === "busy");
    // Wait until main's own row is idle while thr-bg is still busy.
    await until("main row idle while bg subagent busy", () => adapter.getTeam()[0].state === "idle");
    assert.equal(adapter.getState(), "busy", "effective session state stays busy while a background subagent runs");
    assert.equal(adapter.getStream(0).state, "busy", "stream state stays busy while a background subagent runs");

    // Once background subagent finishes, session becomes idle briefly, then flips busy on auto follow-up delta.
    await until("auto follow-up delta flips session busy", () =>
      adapter.getStream(0).items.some((i) => i.text?.includes("Auto follow-up")) && adapter.getState() === "busy",
    );
    await until("auto follow-up turn finishes cleanly", () => adapter.getState() === "idle");
  } finally {
    await adapter.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
