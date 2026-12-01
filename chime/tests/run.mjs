#!/usr/bin/env node
/**
 * Cross-platform test suite for gemini-hooks/chime/hooks/sound.mjs.
 * Replays Antigravity hook JSON payloads through the real sound.mjs process
 * with stubbed afplay / say / powershell.exe and a real local HTTP stub for
 * ConversationService/GetConversation. Zero external dependencies.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.resolve(HERE, "..", "hooks", "sound.mjs");

let pass = 0;
let fail = 0;

const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "chime-stubs-"));

function writeStub(name, body) {
  const full = path.join(stubDir, name);
  fs.writeFileSync(full, body, { mode: 0o755 });
  return full;
}

writeStub(
  "afplay",
  `#!/bin/sh
# args: -v <volume> <file>
printf '%s\\n' "\${3##*/}" >> "$CHIME_TEST_LOG"
`,
);

writeStub(
  "say",
  `#!/bin/sh
# args: -v <voice> <text>
printf 'say[%s]:%s\\n' "$2" "$3" >> "$CHIME_TEST_LOG"
`,
);

// Stub powershell.exe: decode UTF-16LE -EncodedCommand and log it as one line.
writeStub(
  "powershell.exe",
  `#!${process.execPath}
const fs = require("node:fs");
const idx = process.argv.indexOf("-EncodedCommand");
const encoded = idx >= 0 ? process.argv[idx + 1] : "";
const decoded = Buffer.from(encoded, "base64").toString("utf16le");
fs.appendFileSync(process.env.CHIME_TEST_LOG, "ps:" + decoded + "\\n", "utf8");
`,
);

// Local HTTP mock for ConversationService/GetConversation
let mockConvResponse = null;
const server = http.createServer((req, res) => {
  if (req.url === "/product.v1.ConversationService/GetConversation" && mockConvResponse) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(mockConvResponse));
  } else {
    res.writeHead(404);
    res.end("{}");
  }
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const lsAddress = `127.0.0.1:${server.address().port}`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createEnv(overrides = {}) {
  const testTmp = fs.mkdtempSync(path.join(os.tmpdir(), "chime-case-"));
  const logFile = path.join(testTmp, "played.log");
  const ttyFile = path.join(testTmp, "tty");
  fs.writeFileSync(logFile, "", "utf8");
  fs.writeFileSync(ttyFile, "", "utf8");

  const env = {
    HOME: testTmp,
    PATH: `${stubDir}${path.delimiter}${process.env.PATH || ""}`,
    TMPDIR: testTmp,
    TEMP: testTmp,
    TMP: testTmp,
    CHIME_TEST_LOG: logFile,
    GEMINI_CHIME_PLATFORM: "darwin",
    GEMINI_CHIME_TAB_TTY: ttyFile,
    GEMINI_CHIME_CONFIG: path.join(testTmp, "no-config.env"),
    GEMINI_CHIME_REPEAT: "1",
    GEMINI_CHIME_GAP: "0",
    GEMINI_CHIME_DONE_DELAY: "0",
    GEMINI_CHIME_SAY: "0",
    ...overrides,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  return { testTmp, logFile, ttyFile, env };
}

function send(ctx, payload, extraEnv = {}) {
  const env = { ...ctx.env, ...extraEnv };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK], {
      env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const out = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.on("close", () => resolve(Buffer.concat(out).toString("utf8").trim()));
    child.stdin.end(JSON.stringify(payload));
  });
}

async function waitLines(logFile, want = 1, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const lines = fs
      .readFileSync(logFile, "utf8")
      .split(/\r?\n/)
      .filter(Boolean);
    if (lines.length >= want) return lines;
    await sleep(40);
  }
  return fs
    .readFileSync(logFile, "utf8")
    .split(/\r?\n/)
    .filter(Boolean);
}

async function played(ctx, want = 1, timeoutMs = 1500) {
  const lines = await waitLines(ctx.logFile, want, timeoutMs);
  return lines.join(" ");
}

function lastTab(ctx) {
  const data = fs.readFileSync(ctx.ttyFile, "utf8");
  const matches = [...data.matchAll(/\x1b\]1;([^\x07]*)\x07/g)];
  return matches.length ? matches[matches.length - 1][1] : "";
}

function check(name, want, got) {
  if (got === want) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}\n       want=[${want}]\n       got =[${got}]`);
  }
}

function checkIncludes(name, needle, haystack) {
  if (haystack.includes(needle)) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}\n       expected to include: [${needle}]\n       got: [${haystack}]`);
  }
}

const evStop = (reason = "NO_TOOL_CALL", idle = true, cid = "c1", cwd = "/w/ipab") => ({
  hookEventName: "Stop",
  conversationId: cid,
  cwd,
  terminationReason: reason,
  fullyIdle: idle,
});

const evPreTool = (tool, cid = "c1", cwd = "/w/ipab") => ({
  hookEventName: "PreToolUse",
  conversationId: cid,
  cwd,
  toolCall: { id: "t1", name: tool, args: {} },
});

const evPostWrite = (tool, requestFeedback, cid = "c1") => ({
  hookEventName: "PostToolUse",
  conversationId: cid,
  cwd: "/w/ipab",
  toolCall: {
    id: "t1",
    name: tool,
    args: { Path: "/a", ArtifactMetadata: { RequestFeedback: requestFeedback } },
  },
});

const evSimple = (hookEventName, cid = "c1", cwd = "/w/ipab") => ({
  hookEventName,
  conversationId: cid,
  cwd,
});

console.log("gemini-hooks chime/hooks/sound.mjs behaviour");

// --- stdout JSON contract ---------------------------------------------------
{
  const ctx = createEnv();
  check("Stop stdout is valid empty JSON {}", "{}", await send(ctx, evStop()));
  check("PreToolUse stdout is allow decision JSON", '{"decision":"allow"}', await send(ctx, evPreTool("ask_question")));
  check(
    "PreToolUse still returns allow JSON when disabled",
    '{"decision":"allow"}',
    await send(ctx, evPreTool("ask_question"), { GEMINI_CHIME_OFF: "1", GEMINI_CHIME_TAB_TITLE: "0" }),
  );
  check(
    "Stop still returns {} when disabled",
    "{}",
    await send(ctx, evStop(), { GEMINI_CHIME_OFF: "1", GEMINI_CHIME_TAB_TITLE: "0" }),
  );
}

// --- macOS three cue types: DONE / ASK / ERROR ------------------------------
{
  const ctx = createEnv();
  await send(ctx, evStop("NO_TOOL_CALL", true));
  check("macOS Stop (fullyIdle=true) -> Hero.aiff", "Hero.aiff", await played(ctx));
  check("macOS Stop (fullyIdle=true) -> tab title ✅ ipab", "✅ ipab", lastTab(ctx));
}

{
  const ctx = createEnv();
  await send(ctx, evStop("NO_TOOL_CALL", false));
  check("Stop (fullyIdle=false, background busy) -> silent", "", await played(ctx, 1, 350));
  check("Stop (fullyIdle=false) -> tab title untouched", "", lastTab(ctx));
}

{
  const ctx = createEnv();
  await send(ctx, evStop("USER_CANCELED", true));
  check("Stop (USER_CANCELED) -> silent", "", await played(ctx, 1, 350));
  check("Stop (USER_CANCELED) -> tab title ⏹ ipab", "⏹ ipab", lastTab(ctx));
}

{
  const ctx = createEnv();
  await send(ctx, evStop("ERROR", true));
  check("macOS Stop (ERROR) -> Basso.aiff", "Basso.aiff", await played(ctx));
  check("macOS Stop (ERROR) -> tab title ❌ ipab", "❌ ipab", lastTab(ctx));
}

{
  const ctx = createEnv();
  await send(ctx, evPreTool("ask_question"));
  check("macOS PreToolUse(ask_question) -> Ping.aiff", "Ping.aiff", await played(ctx));
  check("macOS PreToolUse(ask_question) -> tab title ❓ ipab", "❓ ipab", lastTab(ctx));
}

{
  const ctx = createEnv();
  await send(ctx, evPreTool("run_command"));
  check("PreToolUse(unrelated tool) -> silent", "", await played(ctx, 1, 350));
}

// --- ASK deduplication ------------------------------------------------------
{
  const ctx = createEnv();
  await send(ctx, evPreTool("ask_question"));
  await send(ctx, evPreTool("ask_question"));
  check("repeated ask_question inside dedup window -> one ASK", "Ping.aiff", await played(ctx, 2, 400));
}

{
  const ctx = createEnv({ GEMINI_CHIME_ASK_DEDUP: "0" });
  await send(ctx, evPreTool("ask_question"));
  await played(ctx, 1);
  await send(ctx, evPreTool("ask_question"));
  check("separate ask_question with DEDUP=0 -> two ASK", "Ping.aiff Ping.aiff", await played(ctx, 2));
}

{
  const ctx = createEnv();
  await send(ctx, evPreTool("ask_question"));
  await played(ctx, 1);
  await send(ctx, evStop("NO_TOOL_CALL", true));
  check("Stop right after ASK still rings DONE", "Ping.aiff Hero.aiff", await played(ctx, 2));
}

// --- RequestFeedback artifact -> Stop upgraded to ASK -----------------------
{
  const ctx = createEnv();
  await send(ctx, evPostWrite("write_file", true));
  await send(ctx, evSimple("PreInvocation"));
  await send(ctx, evStop("NO_TOOL_CALL", true));
  check("RequestFeedback write_file -> PreInvocation -> Stop rings ASK", "Ping.aiff", await played(ctx, 1));
  check("RequestFeedback Stop -> tab title ❓ ipab", "❓ ipab", lastTab(ctx));

  await send(ctx, evStop("NO_TOOL_CALL", true));
  check("next Stop after RequestFeedback consumed -> DONE", "Ping.aiff Hero.aiff", await played(ctx, 2));
}

{
  const ctx = createEnv();
  await send(ctx, evPostWrite("edit_file", true));
  await send(ctx, evStop("NO_TOOL_CALL", true));
  check("RequestFeedback edit_file -> Stop rings ASK", "Ping.aiff", await played(ctx));
}

{
  const ctx = createEnv();
  await send(ctx, evPostWrite("write_file", false));
  await send(ctx, evStop("NO_TOOL_CALL", true));
  check("normal write_file (RequestFeedback=false) -> DONE", "Hero.aiff", await played(ctx));
}

{
  const ctx = createEnv();
  await send(ctx, evPostWrite("write_file", true));
  await send(ctx, evStop("NO_TOOL_CALL", false));
  check("RequestFeedback + Stop(fullyIdle=false) -> still silent", "", await played(ctx, 1, 350));
  await send(ctx, evStop("NO_TOOL_CALL", true));
  check("RequestFeedback preserved until fullyIdle=true -> ASK", "Ping.aiff", await played(ctx, 1));
}

{
  const ctx = createEnv();
  await send(ctx, evPostWrite("write_file", true));
  await send(ctx, evStop("USER_CANCELED", true));
  await send(ctx, evStop("NO_TOOL_CALL", true));
  check("USER_CANCELED clears RequestFeedback -> next Stop is DONE", "Hero.aiff", await played(ctx));
}

// --- deferred DONE cancelled by immediate PreInvocation ---------------------
{
  const ctx = createEnv({ GEMINI_CHIME_DONE_DELAY: "0.4" });
  await send(ctx, evStop("NO_TOOL_CALL", true));
  await send(ctx, evSimple("PreInvocation"));
  await sleep(600);
  check("Stop then immediate PreInvocation -> no premature DONE", "", await played(ctx, 1, 200));
  check("PreInvocation sets tab title to ⏳ ipab", "⏳ ipab", lastTab(ctx));
}

{
  const ctx = createEnv({ GEMINI_CHIME_DONE_DELAY: "0.3" });
  await send(ctx, evStop("NO_TOOL_CALL", true));
  check("Stop with nothing after -> DONE once delay passes", "Hero.aiff", await played(ctx, 1, 1500));
  check("deferred DONE updates tab title to ✅ ipab", "✅ ipab", lastTab(ctx));
}

{
  const ctx = createEnv({ GEMINI_CHIME_DONE_DELAY: "0.3" });
  await send(ctx, evStop("NO_TOOL_CALL", true, "c1"));
  await send(ctx, evSimple("PreInvocation", "c2", "/w/other"));
  check("another conversation's PreInvocation does not cancel c1 DONE", "Hero.aiff", await played(ctx, 1, 1500));
}

// --- custom sounds, chime.env & env precedence ------------------------------
{
  const ctx = createEnv({ GEMINI_CHIME_DONE: "Glass" });
  await send(ctx, evStop());
  check("short macOS sound name resolves to Glass.aiff", "Glass.aiff", await played(ctx));
}

{
  const ctx = createEnv({ GEMINI_CHIME_ERROR: "" });
  await send(ctx, evStop("ERROR", true));
  check("empty GEMINI_CHIME_ERROR mutes error sound", "", await played(ctx, 1, 350));
}

{
  const ctx = createEnv();
  const cfgPath = path.join(ctx.testTmp, "chime.env");
  fs.writeFileSync(
    cfgPath,
    '# comment\nGEMINI_CHIME_DONE="Glass"\nGEMINI_CHIME_ASK=Funk.aiff\nGEMINI_CHIME_ERROR=\'Sosumi\'\n',
  );
  ctx.env.GEMINI_CHIME_CONFIG = cfgPath;
  await send(ctx, evStop());
  await played(ctx, 1);
  await send(ctx, evPreTool("ask_question"));
  await played(ctx, 2);
  await send(ctx, evStop("ERROR", true));
  check("chime.env loads DONE/ASK/ERROR overrides", "Glass.aiff Funk.aiff Sosumi.aiff", await played(ctx, 3));
}

{
  const ctx = createEnv();
  const cfgPath = path.join(ctx.testTmp, "chime.env");
  fs.writeFileSync(cfgPath, "GEMINI_CHIME_DONE=Glass\n");
  ctx.env.GEMINI_CHIME_CONFIG = cfgPath;
  await send(ctx, evStop(), { GEMINI_CHIME_DONE: "Pop" });
  check("explicit env var overrides chime.env", "Pop.aiff", await played(ctx));
}

{
  const ctx = createEnv({ GEMINI_CHIME_OFF: "1" });
  await send(ctx, evStop());
  check("GEMINI_CHIME_OFF=1 mutes sound", "", await played(ctx, 1, 350));
  check("GEMINI_CHIME_OFF=1 still syncs tab title by default", "✅ ipab", lastTab(ctx));
}

{
  const ctx = createEnv({ GEMINI_CHIME_TAB_TITLE: "0" });
  await send(ctx, evStop());
  check("GEMINI_CHIME_TAB_TITLE=0 disables tab title writes", "", lastTab(ctx));
}

// --- default mode is voice announcement (SAY=1) -----------------------------
{
  const ctx = createEnv({ GEMINI_CHIME_SAY: undefined });
  await send(ctx, evStop("NO_TOOL_CALL", true, "c1", "/w/ipab"));
  check("default (SAY unset) macOS DONE speaks 完成了", "say[Tingting]:ipab 完成了", await played(ctx));
}

{
  const ctx = createEnv({ GEMINI_CHIME_SAY: undefined });
  await send(ctx, evPreTool("ask_question", "c1", "/w/ipab"));
  check("default (SAY unset) macOS ASK speaks 需要你决定", "say[Tingting]:ipab 需要你决定", await played(ctx));
}

{
  const ctx = createEnv({ GEMINI_CHIME_SAY: undefined });
  await send(ctx, evStop("ERROR", true, "c1", "/w/ipab"));
  check("default (SAY unset) macOS ERROR speaks 出错了", "say[Tingting]:ipab 出错了", await played(ctx));
}

{
  const ctx = createEnv({ GEMINI_CHIME_SAY: undefined });
  const cfgPath = path.join(ctx.testTmp, "chime.env");
  fs.writeFileSync(cfgPath, "GEMINI_CHIME_SAY=0\n");
  ctx.env.GEMINI_CHIME_CONFIG = cfgPath;
  await send(ctx, evStop());
  check("chime.env GEMINI_CHIME_SAY=0 switches back to chime sound", "Hero.aiff", await played(ctx));
}

{
  const ctx = createEnv({ GEMINI_CHIME_SAY: "1", GEMINI_CHIME_VOICE: "Meijia" });
  await send(ctx, evPreTool("ask_question", "c1", "/w/my_proj"));
  check("SAY=1 custom voice + underscores as spaces", "say[Meijia]:my proj 需要你决定", await played(ctx));
}

{
  const ctx = createEnv({ GEMINI_CHIME_SAY: "1" });
  await send(ctx, { hookEventName: "Stop", conversationId: "c1", terminationReason: "NO_TOOL_CALL", fullyIdle: true });
  check("SAY=1 without cwd falls back to Gemini", "say[Tingting]:Gemini 完成了", await played(ctx));
}

// Missing `say` binary falls back to afplay
{
  const noSayDir = fs.mkdtempSync(path.join(os.tmpdir(), "chime-nosay-"));
  fs.symlinkSync(path.join(stubDir, "afplay"), path.join(noSayDir, "afplay"));
  const ctx = createEnv({ GEMINI_CHIME_SAY: "1", PATH: noSayDir });
  await send(ctx, evStop());
  const got = await played(ctx);
  fs.rmSync(noSayDir, { recursive: true, force: true });
  check("SAY=1 without say binary falls back to Hero.aiff", "Hero.aiff", got);
}

// --- ConversationService: subagent silence & real conversation title --------
{
  mockConvResponse = {
    id: "c1",
    metadata: { parentConversationId: null },
    annotations: { title: "Project Startup Guide" },
  };
  const ctx = createEnv({
    GEMINI_CHIME_SAY: "1",
    ANTIGRAVITY_LS_ADDRESS: lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: "tok",
  });
  await send(ctx, evStop("NO_TOOL_CALL", true, "c1", "/w/ipab"));
  check("GetConversation title wins over cwd in SAY=1", "say[Tingting]:Project Startup Guide 完成了", await played(ctx));
  check("tab title combines project · conversation title", "✅ ipab · Project Startup Guide", lastTab(ctx));
}

{
  mockConvResponse = {
    id: "c1",
    metadata: { parentConversationId: null },
    annotations: { title: "Fix ipab startup bug" },
  };
  const ctx = createEnv({
    ANTIGRAVITY_LS_ADDRESS: lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: "tok",
  });
  await send(ctx, evStop("NO_TOOL_CALL", true, "c1", "/w/ipab"));
  check("tab title avoids duplicating project name already in title", "✅ Fix ipab startup bug", lastTab(ctx));
}

{
  mockConvResponse = {
    id: "sub1",
    metadata: { parentConversationId: "parent1" },
    annotations: { title: "Research Subagent" },
  };
  const ctx = createEnv({
    ANTIGRAVITY_LS_ADDRESS: lsAddress,
    ANTIGRAVITY_CSRF_TOKEN: "tok",
  });
  await send(ctx, evStop("NO_TOOL_CALL", true, "sub1", "/w/ipab"));
  await send(ctx, evPreTool("ask_question", "sub1", "/w/ipab"));
  check("subagent conversation (parentConversationId set) -> silent", "", await played(ctx, 1, 350));
  check("subagent conversation does not overwrite tab title", "", lastTab(ctx));
}
mockConvResponse = null;

// --- Windows (win32) cross-platform paths -----------------------------------
{
  const ctx = createEnv({
    GEMINI_CHIME_PLATFORM: "win32",
    GEMINI_CHIME_SAY: undefined,
    GEMINI_CHIME_TAB_TTY: undefined,
    GEMINI_CHIME_VOLUME: "0.75",
    GEMINI_CHIME_VOICE: "Huihui",
  });
  await send(ctx, evStop("NO_TOOL_CALL", true, "c1", "C:\\Users\\yan\\workspace\\ipab"));
  const out = await played(ctx);
  checkIncludes("Windows default voice uses SpeechSynthesizer", "SpeechSynthesizer", out);
  checkIncludes("Windows voice sets volume 0..100", "$s.Volume = 75", out);
  checkIncludes("Windows voice matches configured voice name", "$want = 'Huihui'", out);
  checkIncludes("Windows voice speaks project + 完成了 (Unicode preserved)", "$s.Speak('ipab 完成了')", out);
}

{
  const ctx = createEnv({
    GEMINI_CHIME_PLATFORM: "win32",
    GEMINI_CHIME_SAY: "1",
    GEMINI_CHIME_TAB_TTY: undefined,
  });
  await send(ctx, evPreTool("ask_question", "c1", "C:\\work\\yan's_app"));
  const out = await played(ctx);
  checkIncludes("Windows voice escapes single quotes safely", "$s.Speak('yan''s app 需要你决定')", out);
}

{
  const ctx = createEnv({
    GEMINI_CHIME_PLATFORM: "win32",
    GEMINI_CHIME_SAY: "0",
    GEMINI_CHIME_TAB_TTY: undefined,
    SystemRoot: "C:\\Windows",
  });
  await send(ctx, evStop("NO_TOOL_CALL", true, "c1", "C:\\work\\ipab"));
  const outDone = await played(ctx, 1);
  checkIncludes("Windows SAY=0 DONE plays chimes.wav", "C:\\Windows\\Media\\chimes.wav", outDone);

  await send(ctx, evPreTool("ask_question", "c1", "C:\\work\\ipab"));
  const outAsk = await played(ctx, 2);
  checkIncludes("Windows SAY=0 ASK plays Windows Notify System Generic.wav", "Windows Notify System Generic.wav", outAsk);

  await send(ctx, evStop("ERROR", true, "c1", "C:\\work\\ipab"));
  const outErr = await played(ctx, 3);
  checkIncludes("Windows SAY=0 ERROR plays Windows Critical Stop.wav", "Windows Critical Stop.wav", outErr);
}

{
  const ctx = createEnv({
    GEMINI_CHIME_PLATFORM: "win32",
    GEMINI_CHIME_SAY: "0",
    GEMINI_CHIME_DONE: "tada",
    GEMINI_CHIME_TAB_TTY: undefined,
    SystemRoot: "C:\\Windows",
  });
  await send(ctx, evStop("NO_TOOL_CALL", true, "c1", "C:\\work\\ipab"));
  const out = await played(ctx);
  checkIncludes("Windows short WAV name resolves under SystemRoot\\Media", "C:\\Windows\\Media\\tada.wav", out);
}

server.close();
fs.rmSync(stubDir, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
