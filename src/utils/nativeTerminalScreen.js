import xterm from '@xterm/headless';

// A real terminal buffer, rather than a concatenation of obsolete redraws.
export class NativeTerminalScreen {
  constructor(onChange, cols = 100, rows = 30) {
    this.terminal = new xterm.Terminal({ cols, rows, scrollback: 200, allowProposedApi: true });
    this.revision = 0;
    this.onChange = onChange;
  }
  write(data) {
    this.flush = new Promise(resolve => this.terminal.write(data, () => { this.revision++; this.onChange?.(this.text()); resolve(); }));
  }
  text() {
    const b = this.terminal.buffer.active;
    return Array.from({ length: this.terminal.rows }, (_, i) => b.getLine(b.viewportY + i)?.translateToString(true) || '').join('\n');
  }
  resize(cols, rows) { if (cols > 0 && rows > 0) this.terminal.resize(cols, rows); }
  dispose() { this.terminal.dispose(); }
}
