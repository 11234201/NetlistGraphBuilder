import { createInputDigest } from './input_digest.js';
import { jsonChunks } from './json_stream.js';

// Only canonical data records enter this writer. Join small tokens locally
// to amortize encoding, never an entire field, array or graph.
export function jsonDigest(record, projectNodes) {
  const stream = createInputDigest();
  let text = '';
  for (const fragment of jsonChunks(record, true, projectNodes)) {
    text += fragment;
    if (text.length >= 16384) {
      stream.update(text);
      text = '';
    }
  }
  stream.update(text);
  return stream.digest();
}
