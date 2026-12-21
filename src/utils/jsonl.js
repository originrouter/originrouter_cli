import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

export function readJsonlAppend(path, position) {
  const empty = { chunk: "", reset: false };
  if (!path) return empty;
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) return empty;
  if (stat.ino === position.fileIno && stat.dev === position.fileDev &&
      stat.size === position.lastSize && stat.mtimeMs === position.lastMtimeMs) return empty;

  let fd;
  try {
    fd = openSync(path, "r");
    const opened = fstatSync(fd);
    if (!opened.isFile()) return empty;
    const reset = position.fileIno != null && (opened.ino !== position.fileIno ||
      opened.dev !== position.fileDev || opened.size < position.byteOffset);
    if (reset) {
      position.byteOffset = 0;
      position.consumedUnterminated = false;
    }
    position.fileIno = opened.ino;
    position.fileDev = opened.dev;
    position.lastSize = opened.size;
    position.lastMtimeMs = opened.mtimeMs;
    const byteOffset = position.byteOffset ?? 0;
    const buffer = Buffer.allocUnsafe(opened.size - byteOffset);
    let count = 0;
    while (count < buffer.length) {
      const read = readSync(fd, buffer, count, buffer.length - count, byteOffset + count);
      if (read === 0) {
        position.lastSize = null;
        break;
      }
      count += read;
    }
    const bytes = buffer.subarray(0, count);
    const afterLastNewline = bytes.lastIndexOf(0x0a) + 1;
    let consumed = afterLastNewline;
    if (afterLastNewline < bytes.length) {
      try {
        JSON.parse(strictUtf8.decode(bytes.subarray(afterLastNewline)));
        consumed = bytes.length;
      } catch {
        // The writer can still be appending the final record.
      }
    }
    if (!consumed) return { chunk: "", reset };

    const text = bytes.toString("utf8", 0, consumed);
    const chunk = position.consumedUnterminated ? text.replace(/^\r?\n/, "") : text;
    position.consumedUnterminated = consumed > afterLastNewline;
    position.byteOffset = byteOffset + consumed;
    return { chunk, reset };
  } catch (error) {
    if (error.code === "ENOENT") return empty;
    throw error;
  } finally {
    if (fd != null) closeSync(fd);
  }
}
