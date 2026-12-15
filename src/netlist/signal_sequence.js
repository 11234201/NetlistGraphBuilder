// Signal sequence offsets run left to right, independently of declaration
// index direction. Slicing and resizing preserve the source positions.
export function concatSignalSequences(items, span) {
  const width = items.reduce((total, item) => addWidths(total, item.width), 0);
  return { kind: "concat", items, width, signed: false, span };
}

export function repeatSignalSequence(item, count, span) {
  const width = Number.isSafeInteger(count) && count > 0 && item.width !== null
    ? item.width * count : null;
  return {
    kind: "repeat",
    item,
    count,
    width: Number.isSafeInteger(width) ? width : null,
    signed: false,
    span
  };
}

export function resizeSignalSequence(sequence, width) {
  if (!Number.isSafeInteger(width) || width < 0 || !Number.isSafeInteger(sequence.width)) return null;
  if (width === sequence.width) return sequence;
  if (width < sequence.width) return sliceSignalSequence(sequence, sequence.width - width, width);
  const extendBy = width - sequence.width;
  const sign = sequence.signed && sequence.width > 0 ? sliceSignalSequence(sequence, 0, 1) : null;
  const fill = sign ? repeatSignalSequence(sign, extendBy, sequence.span)
    : { kind: "fill", digits: sequence.extensionBit || "0", width: extendBy, signed: false, span: sequence.span };
  return { ...concatSignalSequences([fill, sequence], sequence.span), signed: sequence.signed };
}

export function sliceSignalSequence(sequence, start, width) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(width) || start < 0 || width < 0 ||
      !Number.isSafeInteger(sequence.width) || width > sequence.width - start) return null;
  if (start === 0 && width === sequence.width) return sequence;
  if (width === 0) return { kind: "empty", width: 0 };
  if (sequence.kind === "reference") {
    const step = sequence.left <= sequence.right ? 1 : -1;
    const left = sequence.left + start * step;
    return { ...sequence, left, right: left + (width - 1) * step, width, scalar: false, signed: false };
  }
  if (sequence.kind === "fill") return { ...sequence, width, signed: false };
  if (sequence.kind === "slice") return sliceSignalSequence(sequence.item, sequence.start + start, width);
  return { kind: "slice", item: sequence, start, width, signed: false, span: sequence.span };
}

// The query yields ranges in sequence order. A long repetition stays a single
// range carrying its repeat. Inspectors can query a small subrange directly.
export function querySignalSequence(sequence, { start = 0, width = sequence.width, maximumSegments = 4096 } = {}) {
  const limit = Number.isSafeInteger(maximumSegments) ? Math.min(100000, Math.max(0, maximumSegments)) : 4096;
  const runs = [];
  let issue = null;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(width) || !Number.isSafeInteger(sequence.width) ||
      start < 0 || width < 0 || width > sequence.width - start) {
    return { runs, issue: "invalid-sequence-range" };
  }
  visit(sequence, start, width, start, 0);
  return { runs, issue };

  function visit(item, offset, length, sequencePosition, depth, repeated = false) {
    if (!length || issue) return;
    if (depth > 128 || runs.length >= limit) {
      issue = "sequence-segment-budget";
      return;
    }
    if (item.kind === "slice") {
      visit(item.item, item.start + offset, length, sequencePosition, depth + 1, repeated);
    } else if (item.kind === "concat") {
      const end = offset + length;
      let childOffset = 0;
      for (const child of item.items) {
        const from = Math.max(offset, childOffset), to = Math.min(end, childOffset + child.width);
        if (to > from) visit(child, from - childOffset, to - from, sequencePosition + from - offset, depth + 1, repeated);
        childOffset += child.width;
        if (issue || childOffset >= end) break;
      }
    } else if (item.kind === "repeat") {
      const period = item.item.width;
      if (!Number.isSafeInteger(period) || period <= 0) {
        issue = "invalid-sequence-repeat";
        return;
      }
      const firstOffset = offset % period;
      const firstWidth = firstOffset ? Math.min(length, period - firstOffset) : 0;
      // Selecting a single copy gives an exact driver, but still carries
      // replication provenance and cannot establish a two-way alias.
      const copy = repeated || item.count > 1;
      if (firstWidth) visit(item.item, firstOffset, firstWidth, sequencePosition, depth + 1, copy);
      const fullCopies = Math.floor((length - firstWidth) / period);
      const fullWidth = fullCopies * period;
      if (fullCopies === 1) visit(item.item, 0, period, sequencePosition + firstWidth, depth + 1, copy);
      else if (fullCopies > 1 && !issue) {
        if (runs.length >= limit) issue = "sequence-segment-budget";
        else runs.push({
          segment: repeatSignalSequence(item.item, fullCopies, item.span),
          sequencePosition: sequencePosition + firstWidth
        });
      }
      const tailWidth = length - firstWidth - fullWidth;
      if (tailWidth) visit(item.item, 0, tailWidth, sequencePosition + firstWidth + fullWidth, depth + 1, copy);
    } else {
      runs.push({ segment: sliceSignalSequence(item, offset, length), sequencePosition, ...(repeated && { repeated }) });
    }
  }
}

function addWidths(left, right) {
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return null;
  const width = left + right;
  return Number.isSafeInteger(width) ? width : null;
}
