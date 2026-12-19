// JSON.parse reports different position formats across engines. Some V8
// errors identify only the unexpected character. Use it if unambiguous.
export function jsonErrorLocation(error, source) {
  // Only consume a location suffix supplied by the engine. A quoted sample
  // can contain arbitrary numbers and must never control the scan length.
  const location = error.message.match(/line (\d+) column (\d+)(?:\)| of the JSON data)?$/i);
  if (location) return { line: Number(location[1]), column: Number(location[2]) };
  const token = error.message.match(/^Unexpected token '(.)',/u)?.[1];
  const first = token ? source.indexOf(token) : -1;
  const fallback = first >= 0 && first === source.lastIndexOf(token) ? first : source.length;
  const reported = Number(error.message.match(/position (\d+)$/i)?.[1]);
  const offset = Number.isSafeInteger(reported) && reported <= source.length ? reported : fallback;
  let line = 1, start = 0;
  for (let i = 0; i < offset; i++) {
    if (source[i] === "\n" || source[i] === "\r") {
      if (source[i] === "\r" && i + 1 < offset && source[i + 1] === "\n") i++;
      line++;
      start = i + 1;
    }
  }
  return { line, column: offset - start + 1 };
}

// Native SyntaxError messages can quote the whole attachment. Keep the
// original exception and call frames, but remove that excerpt before either
// inline status text or a Worker error (including nested causes) can use it.
export function parseJsonAttachmentText(text) {
  try { return JSON.parse(text); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    const { line, column } = jsonErrorLocation(error, text);
    const message = `Invalid JSON at line ${line} column ${column}`;
    const stack = error.stack?.replace(error.message, message);
    throw Object.assign(error, { message, stack, line, column });
  }
}
