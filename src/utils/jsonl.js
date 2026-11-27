// A filesystem notification can arrive while the writer is still appending
// the last JSON object. Keep its prefix for the next scan; also accept a
// complete final record from writers that omit the trailing newline.
export function completeJsonlChunk(text, offset) {
  const chunk = text.slice(offset);
  if (!chunk || chunk.endsWith("\n")) return chunk;
  const last = chunk.lastIndexOf("\n") + 1;
  try {
    JSON.parse(chunk.slice(last));
    return chunk;
  } catch {
    return chunk.slice(0, last);
  }
}
