import {
  collinearSegmentsOverlap,
  MINIMUM_FOREIGN_WIRE_SEPARATION,
  near,
  parallelSegmentsOverlap,
  segmentsConflict
} from "./orthogonalRouting.js";

// queryReservedSegments already returned every foreign reservation in the
// detour box, including distinct records with identical geometry. For a fixed
// x, a crossing contributes a point and a parallel overlap an interval.
// Only a strict intersection with the scored vertical span contributes.
export class DetourColumnScores {
  prepare(box, segments, sourceX, targetX) {
    this.box = box;
    this.segments = segments;
    this.columns = new Map([[sourceX, undefined], [targetX, undefined]]);
  }

  count({ start, end }) {
    if (!fixedPoint(start) || !fixedPoint(end)) return undefined;
    const x = start.x;
    if (x !== end.x || !this.columns?.has(x) || near(start.y, end.y)) return undefined;
    const low = Math.min(start.y, end.y), high = Math.max(start.y, end.y);
    const padding = MINIMUM_FOREIGN_WIRE_SEPARATION;
    const { left, right, top, bottom } = this.box;
    if (!(x - padding >= left && x + padding <= right && low - padding >= top && high + padding <= bottom)) {
      return undefined;
    }
    let column = this.columns.get(x);
    if (column === undefined) {
      // Only pay for a summary once the same column is scored again.
      this.columns.set(x, null);
      return undefined;
    }
    if (!column) {
      column = summarize(this.segments, { start: { x, y: top }, end: { x, y: bottom } });
      if (!column) {
        this.columns.clear();
        return undefined;
      }
      this.columns.set(x, column);
    }
    return preceding(column.starts, high, false) - preceding(column.ends, low, true);
  }
}

function fixedPoint(point) {
  return Number.isFinite(Object.getOwnPropertyDescriptor(point, "x")?.value) &&
    Number.isFinite(Object.getOwnPropertyDescriptor(point, "y")?.value);
}

function summarize(segments, span) {
  const starts = [], ends = [];
  for (const segment of segments) {
    const start = Object.getOwnPropertyDescriptor(segment, "start")?.value;
    const end = Object.getOwnPropertyDescriptor(segment, "end")?.value;
    if (!start || !end) return null;
    if (!fixedPoint(start) || !fixedPoint(end) || (start.x !== end.x && start.y !== end.y)) return null;
    if (segmentsConflict(span, segment) || collinearSegmentsOverlap(span, segment) ||
        parallelSegmentsOverlap(span, segment)) {
      starts.push(Math.min(start.y, end.y));
      ends.push(Math.max(start.y, end.y));
    }
  }
  starts.sort((a, b) => a - b);
  ends.sort((a, b) => a - b);
  return { starts, ends };
}

function preceding(values, y, inclusive) {
  let first = 0, last = values.length;
  while (first < last) {
    const mid = Math.floor((first + last) / 2);
    if (values[mid] < y || (inclusive && values[mid] === y)) first = mid + 1;
    else last = mid;
  }
  return first;
}
