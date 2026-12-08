export { NativeTerminalScreen as AgyNativeScreen } from "../../utils/nativeTerminalScreen.js";

const NATIVE_CONFIRMATION_PROMPT_RE = /^\s*(Run this command\?|Accept this file edit\?|Allow creation of this file\?|Allow access to this file\?|Allow [^\n?]{1,120}\?)\s*$/gm;

function confirmationKind(prompt) {
  if (/^Run this command\?$/i.test(prompt)) return 'command';
  if (/^Allow access to this file\?$/i.test(prompt)) return 'file_access';
  if (/^Accept this file edit\?$/i.test(prompt)) return 'file_edit';
  if (/^Allow creation of this file\?$/i.test(prompt)) return 'file_create';
  return 'allow';
}

// Parse an active Antigravity native tool confirmation modal from the rendered
// terminal screen (never from historical scrollback above an idle prompt).
export function agyNativeConfirmationPanel(text) {
  const screen = String(text || '');
  if (!screen) return null;
  const footer = screen.trimEnd().split('\n').slice(-8).join('\n');
  const editor = /^\s*>[^\n]*\n[─━-]{3,}/m.test(footer);
  if (editor && /\? for shortcuts/.test(footer) && !/esc to cancel|esc to interrupt/i.test(footer)) return null;
  if (/Question \d+\/\d+:/.test(screen)) return null;
  if (/^\s*Do you trust the contents of this project\?\s*$/m.test(screen)) return null;
  const match = [...screen.matchAll(NATIVE_CONFIRMATION_PROMPT_RE)].at(-1);
  if (!match) return null;
  const prompt = match[1].trim();
  const afterPrompt = screen.slice(match.index + match[0].length);
  const options = [];
  for (const line of afterPrompt.split('\n')) {
    const opt = line.match(/^\s*([>❯]?)\s*(\d+)\.\s+([^\n]+)/);
    if (opt) {
      const num = Number(opt[2]);
      if (num !== options.length + 1) break;
      options.push({
        number: num,
        index: options.length,
        cursor: Boolean(opt[1]),
        label: opt[3].trim(),
      });
    } else if (options.length && /^\s*(?:↑\/↓|esc to cancel)/i.test(line)) {
      break;
    }
  }
  const yesOption = options.find(o => o.number === 1 && /^Yes\b/i.test(o.label));
  const noOption = [...options].reverse().find(o => /^No\b/i.test(o.label));
  if (!yesOption || !noOption) return null;

  const beforePrompt = screen.slice(0, match.index);
  const headerLines = beforePrompt.split('\n');
  let blockStart = 0;
  for (let i = headerLines.length - 1; i >= 0; i--) {
    if (/^\s*[─━-]{8,}\s*$/.test(headerLines[i])) {
      blockStart = i + 1;
      break;
    }
  }
  const bodyLines = headerLines.slice(blockStart).map(l => l.trimEnd());
  const body = bodyLines.join('\n').trim();
  const kind = confirmationKind(prompt);
  const reasonMatch = body.match(/^\s*Reason:\s*([\s\S]*?)(?=\n\s*(?:Requesting permission for:|Read:|Write:|Edit:|Create:|$))/m);
  const reason = reasonMatch ? reasonMatch[1].replace(/\s+/g, ' ').trim() : '';
  let filePath = '';
  if (kind === 'file_access') {
    // Capture Read:/Write:/Edit:/Create: header lines, including narrow-terminal
    // wrapped continuation lines up to the first blank line or next field label.
    const fileMatch = body.match(/^\s*(?:Read|Write|Edit|Create):\s*([^\n]+(?:\n(?!\s*(?:$|Reason:|Requesting permission for:|Read:|Write:|Edit:|Create:))[^\n]+)*)/m);
    filePath = fileMatch ? fileMatch[1].replace(/\n\s*/g, '').trim() : '';
  } else if (kind === 'file_edit' || kind === 'file_create') {
    // Only read an explicit header line (never scrape `Path:`/`File:` from inside a code diff).
    const fileMatch = body.match(/^\s*(?:Create file|Edit file|Write|Edit|Create):\s*([^\n]+)/m);
    filePath = fileMatch ? fileMatch[1].trim() : '';
  }
  const cmdMatch = body.match(/^\s*Requesting permission for:\s*\n([\s\S]+)$/m);
  const command = cmdMatch ? cmdMatch[1].trim() : '';
  const fingerprint = `${kind}\0${prompt}\0${filePath}\0${command}\0${reason}`;
  return { kind, prompt, reason, filePath, command, body, options, yesOption, noOption, fingerprint };
}

export function agyScreenState(text) {
  const footer = text.trimEnd().split('\n').slice(-8).join('\n');
  const editor = /^\s*>[^\n]*\n[─━-]{3,}/m.test(footer);
  if (editor && /\? for shortcuts/.test(footer) && !/esc to cancel|esc to interrupt/i.test(footer)) return 'idle';
  if (/Select login method:|You are currently not signed in|Sign in to Antigravity/.test(text)
      && !/\? for shortcuts|Auto mode:/.test(text)) return 'needs_login';
  if (/^\s*Do you trust the contents of this project\?\s*$/m.test(text)) return 'needs_native_trust';
  if (/Question \d+\/\d+:/.test(text)) return 'question';
  if (/^\s*(?:Run this command\?|Accept this file edit\?|Allow creation of this file\?|Allow access to this file\?|Allow [^\n?]{1,120}\?|Switch Model|Set Effort|Settings|Select.*mode)\s*$/m.test(text)) return 'native_panel';
  return 'unknown';
}
