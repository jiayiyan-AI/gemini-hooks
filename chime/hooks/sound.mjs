#!/usr/bin/env node
/**
 * Cross-platform (macOS + Windows) audible cue & terminal tab-title sync
 * for Antigravity / Gemini CLI (`agy`).
 *
 * Three distinct cues (voice announcement by default, configurable to sounds):
 *   DONE   -- main session finished & idle   (macOS: Hero.aiff / Win: chimes.wav)
 *   ASK    -- blocked on user decision       (macOS: Ping.aiff / Win: Windows Notify System Generic.wav)
 *   ERROR  -- turn terminated with ERROR     (macOS: Basso.aiff / Win: Windows Critical Stop.wav)
 *
 * Config via env vars OR ~/.gemini/config/chime.env (env vars always win):
 *   GEMINI_CHIME_OFF=1               disable sound/voice (tab title optional)
 *   GEMINI_CHIME_SAY=1               default 1: voice; 0: sound effects
 *   GEMINI_CHIME_VOICE=Tingting      voice name (macOS exact; Win substring or default)
 *   GEMINI_CHIME_DONE=<path|name>    DONE sound path or system sound name ("" mutes)
 *   GEMINI_CHIME_ASK=<path|name>     ASK sound path or system sound name ("" mutes)
 *   GEMINI_CHIME_ERROR=<path|name>   ERROR sound path or system sound name ("" mutes)
 *   GEMINI_CHIME_VOLUME=0.6          0.0..1.0 volume
 *   GEMINI_CHIME_REPEAT=3            sound repeat count
 *   GEMINI_CHIME_GAP=0.2             seconds between sound repeats
 *   GEMINI_CHIME_ASK_DEDUP=10        seconds one ASK episode stays deduplicated
 *   GEMINI_CHIME_DONE_DELAY=3        seconds DONE waits for a follow-up invocation
 *   GEMINI_CHIME_TAB_TITLE=1         macOS: sync terminal tab title via OSC 1 (0 disables)
 *   GEMINI_CHIME_KEEP_AWAKE=1        prevent system idle sleep while agent is busy (0 disables)
 *   GEMINI_CHIME_LOG=<path>          append a diagnostic line per cue
 *   GEMINI_CHIME_CONFIG=<path>       config file (default: ~/.gemini/config/chime.env)
 */

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SELF_PATH = fileURLToPath(import.meta.url);

const ALLOWLIST_KEYS = new Set([
  "GEMINI_CHIME_OFF",
  "GEMINI_CHIME_DONE",
  "GEMINI_CHIME_ASK",
  "GEMINI_CHIME_ERROR",
  "GEMINI_CHIME_VOLUME",
  "GEMINI_CHIME_REPEAT",
  "GEMINI_CHIME_GAP",
  "GEMINI_CHIME_ASK_DEDUP",
  "GEMINI_CHIME_DONE_DELAY",
  "GEMINI_CHIME_LOG",
  "GEMINI_CHIME_SAY",
  "GEMINI_CHIME_VOICE",
  "GEMINI_CHIME_TAB_TITLE",
  "GEMINI_CHIME_TAB_TTY",
  "GEMINI_CHIME_KEEP_AWAKE",
]);

function loadConfigFile(env) {
  const cfg = env.GEMINI_CHIME_CONFIG || path.join(os.homedir(), ".gemini", "config", "chime.env");
  let raw;
  try {
    raw = fs.readFileSync(cfg, "utf8");
  } catch {
    return;
  }
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!ALLOWLIST_KEYS.has(key)) continue;
    if (Object.prototype.hasOwnProperty.call(env, key)) continue;
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    env[key] = val;
  }
}

function getPlatform(env) {
  return env.GEMINI_CHIME_PLATFORM || process.platform;
}

function defaultSounds(platform, env) {
  if (platform === "win32") {
    const mediaDir = path.win32.join(env.SystemRoot || "C:\\Windows", "Media");
    return {
      done: path.win32.join(mediaDir, "chimes.wav"),
      ask: path.win32.join(mediaDir, "Windows Notify System Generic.wav"),
      error: path.win32.join(mediaDir, "Windows Critical Stop.wav"),
    };
  }
  return {
    done: "/System/Library/Sounds/Hero.aiff",
    ask: "/System/Library/Sounds/Ping.aiff",
    error: "/System/Library/Sounds/Basso.aiff",
  };
}

function resolveSound(raw, platform, env) {
  if (!raw) return "";
  let s = raw;
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    s = path.join(os.homedir(), s.slice(2));
  }
  if (s.includes("/") || s.includes("\\")) {
    return s;
  }
  if (platform === "win32") {
    const mediaDir = path.win32.join(env.SystemRoot || "C:\\Windows", "Media");
    const exact = path.win32.join(mediaDir, s);
    if (fs.existsSync(exact)) return exact;
    return s.toLowerCase().endsWith(".wav") ? exact : `${exact}.wav`;
  }
  const exact = `/System/Library/Sounds/${s}`;
  if (fs.existsSync(exact)) return exact;
  const withExt = s.toLowerCase().endsWith(".aiff") ? exact : `${exact}.aiff`;
  if (fs.existsSync(withExt)) return withExt;
  return s;
}

function findInPath(cmd, env, platform) {
  const pathVar = env.PATH || env.Path || "";
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, cmd);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      if (platform === "win32") {
        try {
          fs.accessSync(full, fs.constants.F_OK);
          return full;
        } catch {
          // continue
        }
      }
    }
  }
  return null;
}

function psSingleQuote(str) {
  return `'${String(str).replace(/'/g, "''")}'`;
}

function encodePsCommand(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}

function clamp(n, min, max, fallback) {
  const num = Number(n);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function safeFileSegment(str, fallback) {
  const clean = String(str || "").replace(/[^a-zA-Z0-9._-]/g, "_");
  return clean || fallback;
}

function appendLog(logPath, line) {
  if (!logPath) return;
  try {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");
    fs.appendFileSync(logPath, `${hh}:${mm}:${ss} ${line}\n`, "utf8");
  } catch {
    // ignore log failures
  }
}

function writeOscTabTitle(target, icon, label) {
  if (!target) return;
  try {
    fs.writeFileSync(target, `\x1b]1;${icon} ${label}\x07`, "utf8");
  } catch {
    // ignore TTY errors
  }
}

function findTabTty(platform, env) {
  if (env.GEMINI_CHIME_TAB_TTY) return env.GEMINI_CHIME_TAB_TTY;
  if (platform !== "darwin" && platform !== "linux") return "";

  let pid = process.pid;
  let fallback = "";
  for (let depth = 0; depth < 12 && pid > 1; depth++) {
    let out;
    try {
      out = execFileSync("ps", ["-o", "ppid=,tty=,comm=", "-p", String(pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      break;
    }
    if (!out) break;
    const match = out.match(/^(\d+)\s+(\S+)\s+(.+)$/);
    if (!match) break;
    const ppid = Number(match[1]);
    const tty = match[2];
    const comm = match[3].trim();
    if (tty && tty !== "??" && tty !== "?") {
      const devPath = tty.startsWith("/dev/") ? tty : `/dev/${tty}`;
      try {
        fs.accessSync(devPath, fs.constants.W_OK);
        const baseComm = path.basename(comm);
        if (baseComm === "agy") return devPath;
        if (!fallback) fallback = devPath;
      } catch {
        // not writable
      }
    }
    pid = ppid;
  }
  return fallback;
}

function findHostPid(platform, env) {
  const override = Number(env.GEMINI_CHIME_AWAKE_WATCH_PID);
  if (Number.isInteger(override) && override > 1) return override;
  if (platform !== "darwin") return 0;

  let pid = process.pid;
  let fallback = 0;
  const shells = new Set(["sh", "zsh", "bash", "dash", "ksh", "fish"]);
  for (let depth = 0; depth < 12 && pid > 1; depth++) {
    let out;
    try {
      out = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      break;
    }
    if (!out) break;
    const match = out.match(/^(\d+)\s+(.+)$/);
    if (!match) break;
    const ppid = Number(match[1]);
    const baseComm = path.basename(match[2].trim());
    if (depth > 0 && pid > 1 && !shells.has(baseComm)) {
      if (/^(agy|antigravity|language_server)/i.test(baseComm)) {
        return pid;
      }
      if (!fallback) fallback = pid;
    }
    pid = ppid;
  }
  return fallback;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readAwakePid(pidFile) {
  try {
    const parsed = Number(fs.readFileSync(pidFile, "utf8").trim());
    return Number.isInteger(parsed) && parsed > 1 ? parsed : 0;
  } catch {
    return 0;
  }
}

function acquireKeepAwake(pidFile, platform, env, logPath, conversation, event) {
  const existing = readAwakePid(pidFile);
  if (existing && isPidAlive(existing)) {
    return;
  }
  try {
    fs.unlinkSync(pidFile);
  } catch {
    // ignore
  }

  let child = null;
  const watchPid = findHostPid(platform, env);

  if (platform === "win32") {
    const psBin = findInPath("powershell.exe", env, "win32") || "powershell.exe";
    const maxSec = 43200;
    const script = [
      'Add-Type -Namespace Win32 -Name Power -MemberDefinition \'[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags);\'',
      "[Win32.Power]::SetThreadExecutionState(0x80000001) | Out-Null",
      `$watch = ${watchPid}`,
      `$deadline = (Get-Date).AddSeconds(${maxSec})`,
      "while ((Get-Date) -lt $deadline) {",
      "  if ($watch -gt 1 -and -not (Get-Process -Id $watch -ErrorAction SilentlyContinue)) { break }",
      "  Start-Sleep -Seconds 5",
      "}",
      "[Win32.Power]::SetThreadExecutionState(0x80000000) | Out-Null",
    ].join("; ");
    try {
      child = spawn(
        psBin,
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encodePsCommand(script)],
        { env, detached: true, stdio: "ignore", windowsHide: true },
      );
    } catch {
      return;
    }
  } else if (platform === "darwin") {
    const cafBin = findInPath("caffeinate", env, platform);
    if (!cafBin) return;
    const args = watchPid > 1 ? ["-i", "-w", String(watchPid)] : ["-i", "-t", "43200"];
    try {
      child = spawn(cafBin, args, { env, detached: true, stdio: "ignore", windowsHide: true });
    } catch {
      return;
    }
  } else {
    return;
  }

  if (!child || !child.pid) return;
  child.on("error", () => {});
  child.unref();

  try {
    fs.mkdirSync(path.dirname(pidFile), { recursive: true });
    fs.writeFileSync(pidFile, String(child.pid), "utf8");
    appendLog(logPath, `${conversation || "noconv"} ${event} awake acquire pid=${child.pid}`);
  } catch {
    try {
      process.kill(child.pid);
    } catch {
      // ignore
    }
  }
}

function releaseKeepAwake(pidFile, logPath, conversation, event) {
  const pid = readAwakePid(pidFile);
  try {
    fs.unlinkSync(pidFile);
  } catch {
    // ignore
  }
  if (!pid) return;
  try {
    process.kill(pid);
    appendLog(logPath, `${conversation || "noconv"} ${event} awake release pid=${pid}`);
  } catch {
    // already exited
  }
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runSyncChild(bin, args, env) {
  return new Promise((resolve) => {
    try {
      const child = spawn(bin, args, {
        env,
        stdio: "ignore",
        windowsHide: true,
      });
      child.on("error", () => resolve(false));
      child.on("exit", (code) => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
}

async function performCue(job, env) {
  const {
    platform,
    chimeOff,
    sayOn,
    voice,
    sound,
    phrase,
    volume,
    repeat,
    gap,
    logPath,
    conversation,
    event,
    cueKind,
  } = job;

  if (chimeOff) return;

  if (platform === "win32") {
    const psBin = findInPath("powershell.exe", env, "win32") || "powershell.exe";
    if (sayOn) {
      const vol100 = Math.round(clamp(volume, 0, 1, 0.6) * 100);
      const script = [
        "Add-Type -AssemblyName System.Speech",
        "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer",
        `$s.Volume = ${vol100}`,
        `$want = ${psSingleQuote(voice || "")}`,
        "if ($want -ne '') {",
        "  $m = $s.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Name -like ('*' + $want + '*') } | Select-Object -First 1",
        "  if ($m) { $s.SelectVoice($m.VoiceInfo.Name) }",
        "}",
        `$s.Speak(${psSingleQuote(phrase)})`,
      ].join("; ");
      appendLog(logPath, `${conversation || "noconv"} ${event} say ${phrase}`);
      const ok = await runSyncChild(
        psBin,
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encodePsCommand(script)],
        env,
      );
      if (ok) return;
    }

    if (!sound) return;
    const fallbackSys =
      cueKind === "error" ? "Hand" : cueKind === "ask" ? "Exclamation" : "Asterisk";
    const gapMs = Math.round(clamp(gap, 0, 10, 0.2) * 1000);
    const reps = Math.round(clamp(repeat, 1, 20, 3));
    const script = [
      "Add-Type -AssemblyName System.Media",
      `$p = ${psSingleQuote(sound)}`,
      `for ($i = 0; $i -lt ${reps}; $i++) {`,
      "  if (Test-Path -LiteralPath $p) {",
      "    $sp = New-Object System.Media.SoundPlayer $p",
      "    $sp.PlaySync()",
      "  } else {",
      `    [System.Media.SystemSounds]::${fallbackSys}.Play()`,
      "  }",
      `  if ($i -lt ${reps - 1} -and ${gapMs} -gt 0) { Start-Sleep -Milliseconds ${gapMs} }`,
      "}",
    ].join("; ");
    appendLog(logPath, `${conversation || "noconv"} ${event} ${path.basename(sound)} x${reps}`);
    await runSyncChild(
      psBin,
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encodePsCommand(script)],
      env,
    );
    return;
  }

  // macOS (darwin) and Unix fallback
  if (sayOn) {
    const sayBin = findInPath("say", env, platform);
    if (sayBin) {
      appendLog(logPath, `${conversation || "noconv"} ${event} say ${phrase}`);
      const ok = await runSyncChild(sayBin, ["-v", voice || "Tingting", phrase], env);
      if (ok) return;
    }
  }

  const afplayBin = findInPath("afplay", env, platform);
  if (!afplayBin || !sound) return;
  try {
    fs.accessSync(sound, fs.constants.R_OK);
  } catch {
    return;
  }

  const vol = String(clamp(volume, 0, 2, 0.6));
  const reps = Math.round(clamp(repeat, 1, 20, 3));
  const gapMs = Math.round(clamp(gap, 0, 10, 0.2) * 1000);
  appendLog(logPath, `${conversation || "noconv"} ${event} ${path.basename(sound)} x${reps}`);
  for (let i = 0; i < reps; i++) {
    await runSyncChild(afplayBin, ["-v", vol, sound], env);
    if (i < reps - 1 && gapMs > 0) await sleepMs(gapMs);
  }
}

async function runWorker() {
  const encoded = process.env.GEMINI_CHIME_WORKER_JOB;
  if (!encoded) return;
  let job;
  try {
    job = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  } catch {
    return;
  }

  if (job.delayMs > 0 && job.tokenFile && job.token) {
    await sleepMs(job.delayMs);
    let current = "";
    try {
      current = fs.readFileSync(job.tokenFile, "utf8");
    } catch {
      return;
    }
    if (current !== job.token) return;
    try {
      fs.unlinkSync(job.tokenFile);
    } catch {
      // ignore
    }
    if (job.tabTarget && job.tabIcon && job.tabLabel) {
      writeOscTabTitle(job.tabTarget, job.tabIcon, job.tabLabel);
    }
  }

  await performCue(job, process.env);
}

function spawnDetachedWorker(job, env) {
  const payload = Buffer.from(JSON.stringify(job), "utf8").toString("base64");
  const child = spawn(process.execPath, [SELF_PATH, "--worker"], {
    env: { ...env, GEMINI_CHIME_WORKER_JOB: payload },
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}

function detectSubagentFromTranscript(transcriptPath) {
  if (!transcriptPath) return null;
  let fd;
  try {
    fd = fs.openSync(transcriptPath, "r");
  } catch {
    return null;
  }
  try {
    const chunkSize = 65536;
    const buf = Buffer.alloc(chunkSize);
    const bytesRead = fs.readSync(fd, buf, 0, chunkSize, 0);
    if (bytesRead <= 0) return null;
    const text = buf.toString("utf8", 0, bytesRead);
    const nl = text.indexOf("\n");
    const firstLine = (nl >= 0 ? text.slice(0, nl) : text).trim();
    if (!firstLine) return null;

    try {
      const entry = JSON.parse(firstLine);
      if (entry?.source === "SYSTEM" || entry?.type === "SYSTEM_MESSAGE") {
        return true;
      }
      if (entry?.type === "USER_INPUT" || (typeof entry?.source === "string" && entry.source.startsWith("USER"))) {
        return false;
      }
      return null;
    } catch {
      // If a single first line exceeded chunkSize, inspect its leading metadata fields.
      if (nl < 0 && bytesRead === chunkSize) {
        const head = firstLine.slice(0, 512);
        if (/"source"\s*:\s*"SYSTEM"/.test(head) || /"type"\s*:\s*"SYSTEM_MESSAGE"/.test(head)) {
          return true;
        }
        if (/"type"\s*:\s*"USER_INPUT"/.test(head) || /"source"\s*:\s*"USER/.test(head)) {
          return false;
        }
      }
      return null;
    }
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }
}

async function fetchConversationMeta(conversation, transcriptPath, stateDir, env) {
  let isSubagent = false;
  let convTitle = "";
  if (!conversation) return { isSubagent, convTitle };

  const subFile = path.join(stateDir, "is_subagent");
  let cachedSub = null;
  try {
    const cached = fs.readFileSync(subFile, "utf8").trim();
    if (cached === "1") {
      return { isSubagent: true, convTitle: "" };
    }
    if (cached === "0") {
      cachedSub = false;
    }
  } catch {
    // not cached yet
  }

  const lsAddr = env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = env.ANTIGRAVITY_CSRF_TOKEN;
  if (lsAddr && csrf) {
    try {
      const resp = await fetch(
        `http://${lsAddr}/product.v1.ConversationService/GetConversation`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": csrf,
          },
          body: JSON.stringify({ conversationId: conversation }),
          signal: AbortSignal.timeout(500),
        },
      );
      if (resp.ok) {
        const data = await resp.json();
        const parent = data?.metadata?.parentConversationId;
        convTitle = typeof data?.annotations?.title === "string" ? data.annotations.title : "";
        isSubagent = Boolean(parent);
        fs.mkdirSync(stateDir, { recursive: true });
        fs.writeFileSync(subFile, isSubagent ? "1" : "0", "utf8");
        return { isSubagent, convTitle };
      }
    } catch {
      // ignore unreachable LS and fall back to transcript inspection
    }
  }

  if (cachedSub !== null) {
    return { isSubagent: cachedSub, convTitle };
  }

  const detected = detectSubagentFromTranscript(transcriptPath);
  if (detected !== null) {
    isSubagent = detected;
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(subFile, isSubagent ? "1" : "0", "utf8");
    } catch {
      // ignore
    }
  }
  return { isSubagent, convTitle };
}

function buildNames(cwd, convTitle) {
  const trimmedCwd = cwd ? cwd.replace(/[\\/]+$/, "") : "";
  const project = trimmedCwd ? trimmedCwd.split(/[\\/]/).pop() || "" : "";
  const title = convTitle && convTitle !== "agy" ? convTitle : "";

  const spokenRaw = title || project || "Gemini";
  const spokenName = spokenRaw.replace(/[_-]+/g, " ");

  let tabLabel;
  if (project && title) {
    if (title.toLowerCase().includes(project.toLowerCase())) {
      tabLabel = title;
    } else {
      tabLabel = `${project} · ${title}`;
    }
  } else {
    tabLabel = title || project || "Gemini";
  }

  // Strip control characters and keep concise for tab bars.
  tabLabel = tabLabel.replace(/[\x00-\x1f\x7f]/g, "");
  if (tabLabel.length > 40) {
    tabLabel = `${tabLabel.slice(0, 39)}…`;
  }

  return { spokenName, tabLabel };
}

function emitResult(event) {
  if (event === "PreToolUse") {
    process.stdout.write('{"decision":"allow"}\n');
  } else {
    process.stdout.write("{}\n");
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function runHook() {
  const rawInput = await readStdin();
  let input = {};
  try {
    input = rawInput.trim() ? JSON.parse(rawInput) : {};
  } catch {
    input = {};
  }

  const event = typeof input.hookEventName === "string" ? input.hookEventName : "";
  const env = { ...process.env };
  loadConfigFile(env);

  const platform = getPlatform(env);
  const chimeOff = env.GEMINI_CHIME_OFF === "1";
  const tabTitleOn = (env.GEMINI_CHIME_TAB_TITLE ?? "1") === "1";
  const keepAwakeOn = (env.GEMINI_CHIME_KEEP_AWAKE ?? "1") === "1";

  if (chimeOff && !tabTitleOn && !keepAwakeOn) {
    emitResult(event);
    return;
  }

  const conversation = typeof input.conversationId === "string" ? input.conversationId : "";
  const cwd = typeof input.cwd === "string" ? input.cwd : "";
  const transcriptPath = typeof input.transcriptPath === "string" ? input.transcriptPath : "";

  const defaults = defaultSounds(platform, env);
  const doneSound = resolveSound(
    Object.prototype.hasOwnProperty.call(env, "GEMINI_CHIME_DONE") ? env.GEMINI_CHIME_DONE : defaults.done,
    platform,
    env,
  );
  const askSound = resolveSound(
    Object.prototype.hasOwnProperty.call(env, "GEMINI_CHIME_ASK") ? env.GEMINI_CHIME_ASK : defaults.ask,
    platform,
    env,
  );
  const errorSound = resolveSound(
    Object.prototype.hasOwnProperty.call(env, "GEMINI_CHIME_ERROR") ? env.GEMINI_CHIME_ERROR : defaults.error,
    platform,
    env,
  );

  const sayOn = (env.GEMINI_CHIME_SAY ?? "1") === "1";
  const voice = env.GEMINI_CHIME_VOICE ?? "Tingting";
  const volume = clamp(env.GEMINI_CHIME_VOLUME ?? 0.6, 0, 2, 0.6);
  const repeat = Math.round(clamp(env.GEMINI_CHIME_REPEAT ?? 3, 1, 20, 3));
  const gap = clamp(env.GEMINI_CHIME_GAP ?? 0.2, 0, 10, 0.2);
  const askDedup = clamp(env.GEMINI_CHIME_ASK_DEDUP ?? 10, 0, 3600, 10);
  const doneDelay = clamp(env.GEMINI_CHIME_DONE_DELAY ?? 3, 0, 60, 3);
  const logPath = env.GEMINI_CHIME_LOG || "";

  const tmpBase = env.TMPDIR || env.TEMP || env.TMP || os.tmpdir();
  const stateDir = path.join(tmpBase, "gemini-chime", safeFileSegment(conversation, "noconv"));
  const pendingDoneFile = path.join(stateDir, "pending_done");
  const pendingFeedbackFile = path.join(stateDir, "pending_feedback");
  const lastAskFile = path.join(stateDir, "last_ask");
  const awakePidFile = path.join(stateDir, "awake.pid");

  const acquireAwake = () => {
    if (!keepAwakeOn) return;
    acquireKeepAwake(awakePidFile, platform, env, logPath, conversation, event);
  };

  const releaseAwake = () => {
    releaseKeepAwake(awakePidFile, logPath, conversation, event);
  };

  const setTabTitle = (icon, tabLabel) => {
    if (!tabTitleOn) return;
    const target = findTabTty(platform, env);
    if (target) writeOscTabTitle(target, icon, tabLabel);
  };

  const baseJob = {
    platform,
    chimeOff,
    sayOn,
    voice,
    volume,
    repeat,
    gap,
    logPath,
    conversation,
    event,
  };

  const triggerAsk = (spokenName, tabLabel) => {
    setTabTitle("❓", tabLabel);
    const nowSec = Math.floor(Date.now() / 1000);
    let lastSec = 0;
    try {
      const parsed = Number(fs.readFileSync(lastAskFile, "utf8").trim());
      if (Number.isFinite(parsed)) lastSec = parsed;
    } catch {
      // none yet
    }
    if (nowSec - lastSec < askDedup) return;
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(lastAskFile, String(nowSec), "utf8");
    spawnDetachedWorker(
      { ...baseJob, cueKind: "ask", sound: askSound, phrase: `${spokenName} 需要你决定` },
      env,
    );
  };

  const triggerError = (spokenName, tabLabel) => {
    setTabTitle("❌", tabLabel);
    spawnDetachedWorker(
      { ...baseJob, cueKind: "error", sound: errorSound, phrase: `${spokenName} 出错了` },
      env,
    );
  };

  const triggerDoneLater = (spokenName, tabLabel) => {
    if (doneDelay <= 0) {
      setTabTitle("✅", tabLabel);
      spawnDetachedWorker(
        { ...baseJob, cueKind: "done", sound: doneSound, phrase: `${spokenName} 完成了` },
        env,
      );
      return;
    }
    fs.mkdirSync(stateDir, { recursive: true });
    const token = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    fs.writeFileSync(pendingDoneFile, token, "utf8");
    const tabTarget = tabTitleOn ? findTabTty(platform, env) : "";
    spawnDetachedWorker(
      {
        ...baseJob,
        cueKind: "done",
        sound: doneSound,
        phrase: `${spokenName} 完成了`,
        delayMs: Math.round(doneDelay * 1000),
        tokenFile: pendingDoneFile,
        token,
        tabTarget,
        tabIcon: "✅",
        tabLabel,
      },
      env,
    );
  };

  const removeIfExists = (p) => {
    try {
      fs.unlinkSync(p);
    } catch {
      // ignore
    }
  };

  switch (event) {
    case "SessionStart": {
      releaseAwake();
      try {
        fs.rmSync(stateDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      const { isSubagent, convTitle } = await fetchConversationMeta(conversation, transcriptPath, stateDir, env);
      if (!isSubagent) {
        const { tabLabel } = buildNames(cwd, convTitle);
        setTabTitle("⏳", tabLabel);
      }
      break;
    }

    case "PreInvocation": {
      // Cancel pending deferred DONE; keep pending_feedback until Stop.
      removeIfExists(pendingDoneFile);
      const { isSubagent, convTitle } = await fetchConversationMeta(conversation, transcriptPath, stateDir, env);
      if (!isSubagent) {
        const { tabLabel } = buildNames(cwd, convTitle);
        setTabTitle("⏳", tabLabel);
        acquireAwake();
      }
      break;
    }

    case "PreToolUse": {
      const tool = input?.toolCall?.name;
      if (tool === "ask_question") {
        const { isSubagent, convTitle } = await fetchConversationMeta(conversation, transcriptPath, stateDir, env);
        if (!isSubagent) {
          releaseAwake();
          const { spokenName, tabLabel } = buildNames(cwd, convTitle);
          triggerAsk(spokenName, tabLabel);
        }
      }
      break;
    }

    case "PostToolUse": {
      const tool = input?.toolCall?.name;
      if (tool === "write_file" || tool === "edit_file") {
        const reqFb = input?.toolCall?.args?.ArtifactMetadata?.RequestFeedback;
        if (reqFb === true) {
          fs.mkdirSync(stateDir, { recursive: true });
          fs.writeFileSync(pendingFeedbackFile, "1", "utf8");
        }
      } else if (tool === "ask_question") {
        const { isSubagent, convTitle } = await fetchConversationMeta(conversation, transcriptPath, stateDir, env);
        if (!isSubagent) {
          const { tabLabel } = buildNames(cwd, convTitle);
          setTabTitle("⏳", tabLabel);
          acquireAwake();
        }
      }
      break;
    }

    case "Stop": {
      const { isSubagent, convTitle } = await fetchConversationMeta(conversation, transcriptPath, stateDir, env);
      if (!isSubagent) {
        const { spokenName, tabLabel } = buildNames(cwd, convTitle);
        const reason = typeof input.terminationReason === "string" ? input.terminationReason : "";
        const fullyIdle = input.fullyIdle !== false;

        if (reason === "USER_CANCELED") {
          releaseAwake();
          removeIfExists(pendingDoneFile);
          removeIfExists(pendingFeedbackFile);
          setTabTitle("⏹", tabLabel);
        } else if (reason === "ERROR") {
          releaseAwake();
          removeIfExists(pendingDoneFile);
          removeIfExists(pendingFeedbackFile);
          triggerError(spokenName, tabLabel);
        } else if (fullyIdle) {
          releaseAwake();
          if (fs.existsSync(pendingFeedbackFile)) {
            removeIfExists(pendingFeedbackFile);
            triggerAsk(spokenName, tabLabel);
          } else {
            triggerDoneLater(spokenName, tabLabel);
          }
        }
      }
      break;
    }
  }

  emitResult(event);
}

if (process.argv.includes("--worker")) {
  runWorker().catch(() => {});
} else {
  runHook().catch(() => {
    try {
      process.stdout.write("{}\n");
    } catch {
      // ignore
    }
  });
}
