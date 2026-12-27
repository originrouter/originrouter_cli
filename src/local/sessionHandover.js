// Handing a terminal over from one conversation to another.
//
// Claude Code can switch conversations while it is running: `/resume` picks
// another conversation, `/branch` forks into a new one, `/clear` starts an
// empty one. Each of those swaps the conversation id and the transcript file
// under the running process, and the SessionStart hook fires again with the
// new id.
//
// That is a problem for us, because the running process is registered as one
// run of one conversation. Left alone the run keeps reporting itself as the
// conversation it started in, so the App shows the old conversation's
// messages under the new one's name, and two runs of the same conversation
// end up sharing one identity.
//
// The fix is to stop pretending the run survived the switch: close this run
// and open the other conversation as a new one. Restarting the *wrapper*
// rather than the agent underneath it is what makes that cheap. A fresh
// wrapper mints its own session id, registers itself, and resolves its
// conversation from scratch — none of which a running wrapper can do, because
// its session id is captured by value in a dozen places.
//
// The wrapper is re-executed rather than forked into the background: a
// detached child would land in its own process group, and the terminal's
// foreground group would be gone, taking the keyboard with it.
import { agyHandoverArgs } from '../adapters/agy/nativeLaunch.js';
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { claudeTranscriptPathForSession } from "../runtime/claudeConversationHistory.js";

// The wrapper's own entry point, next to the sources that re-execute it.
export function originrouterBinPath() {
  return fileURLToPath(new URL("../../bin/originrouter.js", import.meta.url));
}

// The command line for the replacement wrapper.
//
// The old `--resume` goes away whatever it pointed at, and the new one goes
// in right after the subcommand — before any `--` separator and before the
// flags that belong to the agent, so nothing can swallow it.
//
// `argv` is the wrapper's own argument vector (`process.argv.slice(2)`), so
// the replacement is the same invocation the reader typed, with one thing
// changed.
export function rewriteResumeArgv(argv, nativeSessionId, options = {}) {
  const args = Array.isArray(argv) ? argv.map((arg) => String(arg)) : [];
  const nextSessionId = String(options?.nextSessionId || "").trim();
  const nextSessionFlags = nextSessionId ? ["--originrouter-session", nextSessionId] : [];
  if (args[0] === 'agy' || args[0] === 'agy-acp') {
    return [args[0], ...nextSessionFlags, ...agyHandoverArgs(args.slice(1), nativeSessionId, options)];
  }
  if (args[0] === "codex") {
    // A replacement must never replay the original prompt or image, and the
    // previous run's OriginRouter identity must not reclaim the new thread.
    const kept = ["codex"];
    const runFlags = ["--originrouter-session", "--originrouter-run", "--originrouter-conversation", "--originrouter-title"];
    const optionsWithValue = ["--provider", "-c", "--config", "-m", "--model", "-C", "--cd",
      "-a", "--ask-for-approval", "-s", "--sandbox", "--enable", "--disable"];
    for (let index = 1; index < args.length; index++) {
      const arg = args[index];
      if (arg === "--") break;
      const key = arg.split("=")[0];
      if (["-i", "--image", ...runFlags].includes(key)) {
        if (key === arg) index++;
      } else if (["--native-config", "--originrouter-auto-approve", "--strict-config", "--search", "--no-alt-screen"].includes(key)) {
        kept.push(arg);
      } else if (optionsWithValue.includes(key) || key.startsWith("--originrouter-")) {
        kept.push(arg);
        if (key === arg && index + 1 < args.length) kept.push(args[++index]);
      }
    }
    return nativeSessionId
      ? [...kept, ...nextSessionFlags, "resume", String(nativeSessionId)]
      : [...kept, ...nextSessionFlags];
  }
  const runFlags = new Set([
    "--originrouter-session",
    "--originrouter-run",
    "--originrouter-conversation",
    "--originrouter-title",
    "--session-id",
  ]);
  const optionalValueResumeFlags = new Set([
    "--resume",
    "-r",
    "--conversation",
  ]);
  const kept = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") {
      kept.push(...args.slice(index));
      break;
    }
    const eq = arg.indexOf("=");
    const key = eq >= 0 ? arg.slice(0, eq) : arg;
    if (key === "--continue" || key === "-c") {
      continue;
    }
    if (optionalValueResumeFlags.has(key)) {
      if (eq < 0 && index + 1 < args.length && !args[index + 1].startsWith("-")) {
        index += 1;
      }
      continue;
    }
    if (runFlags.has(key)) {
      if (eq < 0) index += 1;
      continue;
    }
    kept.push(arg);
  }
  const resume = nativeSessionId ? ['--resume', String(nativeSessionId)] : [];
  return [kept[0] ?? "claude", ...nextSessionFlags, ...resume, ...kept.slice(1)];
}

// The conversation the reader asked to open, if they named one.
//
// `--resume <id>` resumes that conversation. `--resume` on its own opens
// Claude Code's own picker, in which case the conversation is not known
// until the agent reports it — so there is nothing to check up front.
const CODEX_VALUE_FLAGS = new Set([
  "-c", "--config", "--enable", "--disable",
  "-m", "--model", "-C", "--cd",
  "-a", "--ask-for-approval", "-s", "--sandbox",
  "-i", "--image", "-p", "--profile",
  "--remote", "--remote-auth-token-env", "--add-dir", "--local-provider",
]);

export function isResumeLaunch(args, agent) {
  if (agent === "codex") {
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index];
      if (arg === "--") return false;
      if (CODEX_VALUE_FLAGS.has(arg)) {
        index += 1;
      } else if (!arg.startsWith("-")) {
        return arg === "resume";
      }
    }
    return false;
  }
  const flags = agent === "claude" ? ["-c", "--continue", "-r", "--resume"]
    : agent === "agy" ? ["--conversation"] : [];
  for (const arg of args) {
    if (arg === "--") return false;
    if (flags.includes(arg.split("=")[0])) return true;
  }
  return false;
}

export function parseResumeArgv(args, { agent = null } = {}) {
  const list = Array.isArray(args) ? args.map((arg) => String(arg)) : [];
  for (let index = 0; index < list.length; index += 1) {
    const arg = list[index];
    if (arg.startsWith("--resume=") || arg.startsWith("-r=") || arg.startsWith('--conversation=')) {
      const value = arg.slice(arg.indexOf('=') + 1).trim();
      return value || null;
    }
    if (arg === "--resume" || arg === "-r" || arg === '--conversation') {
      const next = list[index + 1];
      if (!next || next.startsWith("-")) return null;
      return next.trim() || null;
    }
  }
  if (agent === "codex") {
    let inResume = false;
    for (let index = 0; index < list.length; index += 1) {
      const arg = list[index];
      if (arg === "--") break;
      if (CODEX_VALUE_FLAGS.has(arg)) {
        index += 1;
        continue;
      }
      if (arg.startsWith("-")) continue;
      if (!inResume) {
        if (arg === "resume") {
          inResume = true;
          continue;
        }
        return null;
      }
      return arg.trim() || null;
    }
  }
  return null;
}

// Where the handover should land.
//
// `target-open` means the conversation the reader asked for is being used
// somewhere else; we go back to the one they came from rather than leaving
// them with nothing.
//
// A conversation with no transcript of its own cannot be resumed — Claude
// Code would answer "no conversation found" — so a fresh start is the only
// way in. `/clear` produces exactly that: a new, empty conversation.
export function resolveHandoverTarget({
  fromNativeSessionId = null,
  toNativeSessionId = null,
  transcriptPath = null,
  source = null,
  cwd = process.cwd(),
  holder = null,
  transcriptPathFor = (nativeId) => claudeTranscriptPathForSession(cwd, nativeId),
  transcriptSize = defaultTranscriptSize,
  resumeWithoutTranscript = false,
} = {}) {
  const blocked = Boolean(holder);
  const normalizedSource = String(source || "").trim().toLowerCase();
  const isClear = !blocked && (normalizedSource === "clear" || normalizedSource === "new");
  const target = blocked ? fromNativeSessionId : toNativeSessionId;
  const path = transcriptPathFor(target);
  const resumable = !isClear && Boolean(
    target && (resumeWithoutTranscript || (path && transcriptSize(path) > 0)),
  );
  const reason = blocked
    ? "target-open"
    : isClear
      ? "clear"
      : (normalizedSource === "fork" || normalizedSource === "branch")
        ? "branch"
        : "switch";

  return {
    mode: resumable ? "resume" : "fresh",
    resumeNativeSessionId: resumable ? target : null,
    transcriptPath: path,
    reason,
    holder,
  };
}

function defaultTranscriptSize(path) {
  try {
    return existsSync(path) ? statSync(path).size : 0;
  } catch {
    return 0;
  }
}

// Start the replacement wrapper.
//
// The note travels in the environment rather than on the terminal: the
// replacement opens a full-screen agent UI, and anything printed before it
// starts is scrolled away.
export function spawnReplacementWrapper({
  argv,
  binPath = originrouterBinPath(),
  note = "",
  env = process.env,
  spawnFn = spawn,
} = {}) {
  const childEnv = note
    ? { ...env, ORIGINROUTER_HANDOFF_NOTE: String(note) }
    : env;
  return spawnFn(process.execPath, [binPath, ...argv], {
    stdio: "inherit",
    env: childEnv,
  });
}

// The note the previous run left for us, if any.
export function readHandoffNote(env = process.env) {
  const note = String(env.ORIGINROUTER_HANDOFF_NOTE || "").trim();
  return note || "";
}
