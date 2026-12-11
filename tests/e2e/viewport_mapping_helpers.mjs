import assert from "node:assert/strict";

export async function viewportMapping(mount) {
  return mount.locator("svg").evaluate((svg) => {
    const matrix = svg.querySelector(".schematic-content").getScreenCTM();
    const { x, y, width, height } = svg.viewBox.baseVal;
    const rect = svg.getBoundingClientRect();
    const toolbar = svg.ownerDocument.querySelector("#focusedToolbar");
    return { matrix: [matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f],
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      center: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
      focusedToolbarHeight: toolbar?.getBoundingClientRect().height ?? 0,
      worldPoints: [{ x, y }, { x: x + width, y }, { x, y: y + height }] };
  });
}

export function expectViewportMapping(actual, expected, action) {
  const project = ([a, b, c, d, e, f], { x, y }) => ({ x: a * x + c * y + e, y: b * x + d * y + f });
  const centerShift = { x: actual.center.x - expected.center.x, y: actual.center.y - expected.center.y };
  assert.ok(Number.isFinite(centerShift.x) && Number.isFinite(centerShift.y), "Viewport centers have finite CSS coordinates");
  const pixelDrift = Math.max(...expected.worldPoints.map((point) => {
    const before = project(expected.matrix, point), after = project(actual.matrix, point);
    return Math.hypot(after.x - before.x - centerShift.x, after.y - before.y - centerShift.y);
  }));
  const axisScales = ([a, b, c, d]) => [Math.hypot(a, b), Math.hypot(c, d)];
  const beforeScales = axisScales(expected.matrix), afterScales = axisScales(actual.matrix);
  assert.ok([...beforeScales, ...afterScales].every(scale => Number.isFinite(scale) && scale > 0), "Viewport mappings have positive finite CSS scales");
  const scaleDrift = Math.max(...beforeScales.map((scale, index) => Math.abs(afterScales[index] / scale - 1)));
  assert.ok(Number.isFinite(pixelDrift) && Number.isFinite(scaleDrift), "Viewport mappings have finite screen and scale differences");
  // Reframing preserves the screen projection, but its full-precision camera
  // serialization may differ by a few floating-point ulps. Compare three
  // non-collinear world points relative to each SVG viewport's own center and
  // both actual CSS scales without rounding. A toolbar/panel resize can move
  // that center; unchanged viewport bounds retain the exact original check.
  assert.ok(pixelDrift <= 1e-6 && scaleDrift <= 1e-12,
    `${action}: ${pixelDrift}px drift relative to viewport center, ${scaleDrift} relative CSS scale drift; ${JSON.stringify({ centerShift, expected, actual })}`);
}
