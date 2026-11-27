export { NativeTerminalScreen as AgyNativeScreen } from "../../utils/nativeTerminalScreen.js";

export function agyScreenState(text) {
  const footer = text.trimEnd().split('\n').slice(-8).join('\n');
  const editor = /^\s*>[^\n]*\n[─━-]{3,}/m.test(footer);
  if (editor && /\? for shortcuts/.test(footer) && !/esc to cancel|esc to interrupt/i.test(footer)) return 'idle';
  if (/Select login method:|You are currently not signed in|Sign in to Antigravity/.test(text)
      && !/\? for shortcuts|Auto mode:/.test(text)) return 'needs_login';
  if (/^\s*Do you trust the contents of this project\?\s*$/m.test(text)) return 'needs_native_trust';
  if (/Question \d+\/\d+:/.test(text)) return 'question';
  if (/^\s*(?:Allow access to this file\?|Allow .*\?|Switch Model|Set Effort|Settings|Select.*mode)\s*$/m.test(text)) return 'native_panel';
  return 'unknown';
}
