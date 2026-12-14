const HIT_AREA_CLASSES = /(?:^|\s)(?:wire-hit-area|bus-adapter-hit|bus-adapter-common-hit)(?:\s|$)/;
const SECONDARY_TEXT_CLASSES = /(?:^|\s)(?:wire-label|pin-label|node-meta|timing-badge|bus-tap-label)(?:\s|$)/;
const NODE_LABEL = /(?:^|\s)node-label(?:\s|$)/;
const PORT_LABEL = /(?:^|\s)port-label(?:\s|$)/;
const PORT_LABEL_WITH_BADGE = /(?:^|\s)port-label-with-badge(?:\s|$)/;
const PATH_DATA_PATTERN = /^\s*[Mm][MmLlHhVvCcSsQqTtAaZz0-9eE+.,\s-]*$/;
const PATH_COORDINATES = /[-+]?(?:[0-9]*\.)?[0-9]+(?:[eE][-+]?[0-9]+)?/g;
const FULL_CIRCLE = Math.PI * 2;

export function createCanvasPrimitivePainter(theme, Path = globalThis.Path2D) {
  const paths = new WeakMap();
  let baseStyles = new WeakMap();
  let overlayStyles = new WeakMap();

  function paint(context, root, options = {}) {
    if (root?.type !== "element") throw new TypeError("Missing Canvas render primitive");
    const rootClass = combineClasses(root.attributes?.class, options.groupClass);
    const wireWidth = options.wireWidth;
    let wireLabel;

    function visit(primitive, parentClass) {
      const { tag, attributes = {}, children = [] } = primitive;
      if (tag === "title" || tag === "desc" || HIT_AREA_CLASSES.test(attributes.class)) return;
      if (tag === "g") {
        const groupClass = primitive === root ? rootClass : combineClasses(parentClass, attributes.class);
        for (const child of children) visit(child, groupClass);
        return;
      }
      const role = options.accept?.(attributes, tag) ?? (options.accept ? false : "base");
      const lowDetail = options.secondaryText === false;
      if (!role || (tag === "text" && (options.hideText || (lowDetail &&
          (SECONDARY_TEXT_CLASSES.test(attributes.class) || NODE_LABEL.test(attributes.class) && !PORT_LABEL.test(attributes.class)))))) return;
      if (!options.groupClass && role === "base" && attributes.class === "node-selection-outline") return;
      const style = readStyle(primitive, parentClass, wireWidth, role, options.groupClass);
      if (!style.visible) return;
      if (tag === "text") {
        paintText(context, attributes, children, style, lowDetail && PORT_LABEL_WITH_BADGE.test(attributes.class) ? 6 : 0);
        if (attributes.class === "wire-label") wireLabel = { attributes, style };
      } else paintShape(context, readPath(primitive), style, role === "outline", options.selectionRim);
    }

    visit(root, rootClass);
    return wireLabel;
  }

  function readStyle(primitive, parentClass, wireWidth, role, groupClass) {
    if (role === "base" && !groupClass) {
      let style = baseStyles.get(primitive);
      if (!style) baseStyles.set(primitive, style = theme.read(primitive.tag, primitive.attributes, parentClass, wireWidth));
      return style;
    }
    let styles = overlayStyles.get(primitive);
    if (!styles) overlayStyles.set(primitive, styles = new Map());
    const key = `${parentClass}/${role}`;
    let style = styles.get(key);
    if (!style) {
      let attributes = primitive.attributes;
      if (role === "pin") attributes = { ...attributes, class: combineClasses(attributes?.class, "is-selected") };
      // Auxiliary arcs have their own geometry but use the same group stroke
      // as the main shape while a selection surrounds both.
      if (role === "outline" && attributes?.class === "gate-extra-shape") {
        attributes = { ...attributes, class: "gate-extra-shape node-shape" };
      }
      styles.set(key, style = theme.read(primitive.tag, attributes, parentClass, wireWidth));
    }
    return style;
  }

  function readPath(primitive) {
    let path = paths.get(primitive);
    if (!path) paths.set(primitive, path = createPath(Path, primitive.tag, primitive.attributes || {}));
    return path;
  }

  function resetStyles() {
    baseStyles = new WeakMap();
    overlayStyles = new WeakMap();
  }

  return Object.freeze({ paint, resetStyles });
}

function combineClasses(first, second) {
  return first && second ? `${first} ${second}` : first || second || "";
}

function createPath(Path, tag, attributes) {
  if (tag === "path") {
    const coordinates = typeof attributes.d === "string" && attributes.d.match(PATH_COORDINATES);
    if (!PATH_DATA_PATTERN.test(attributes.d) || !coordinates || coordinates.length < 2 ||
        !coordinates.every(value => Number.isFinite(Number(value)))) throw new TypeError("Invalid Canvas path data");
    return new Path(attributes.d);
  }
  const path = new Path();
  if (tag === "rect") {
    const values = numbers(attributes, ["x", "y", "width", "height"]);
    const radius = Number(attributes.rx || attributes.ry || 0);
    if (!Number.isFinite(radius) || radius < 0 || values[2] < 0 || values[3] < 0) throw new RangeError("Invalid Canvas rectangle");
    if (radius) path.roundRect(...values, radius);
    else path.rect(...values);
  } else if (tag === "circle") {
    const [x, y, radius] = numbers(attributes, ["cx", "cy", "r"]);
    if (radius < 0) throw new RangeError("Invalid Canvas circle");
    path.arc(x, y, radius, 0, FULL_CIRCLE);
  } else if (tag === "line") {
    const [x1, y1, x2, y2] = numbers(attributes, ["x1", "y1", "x2", "y2"]);
    path.moveTo(x1, y1);
    path.lineTo(x2, y2);
  } else if (tag === "polygon" || tag === "polyline") {
    const points = String(attributes.points || "").trim().split(/[\s,]+/).map(Number);
    if (points.length < 4 || points.length % 2 || !points.every(Number.isFinite)) throw new TypeError("Invalid Canvas points");
    path.moveTo(points[0], points[1]);
    for (let index = 2; index < points.length; index += 2) path.lineTo(points[index], points[index + 1]);
    if (tag === "polygon") path.closePath();
  } else {
    throw new TypeError(`Unsupported Canvas primitive ${tag}`);
  }
  return path;
}

function numbers(attributes, names) {
  const values = names.map(name => Number(attributes[name]));
  if (!values.every(Number.isFinite)) throw new TypeError("Non-finite Canvas geometry");
  return values;
}

// Stroke the very same path twice so gaps, bends and dashes coincide. Canvas
// already applies DPR in its transform. Sizes here are in CSS pixels.
export function paintSelectionRim(context, { color, scale }, draw) {
  const inner = context.strokeStyle;
  const width = Math.max(context.lineWidth, 2 / scale);
  context.strokeStyle = color;
  context.lineWidth = width + 2 * 1.5 / scale;
  draw();
  context.strokeStyle = inner;
  context.lineWidth = width;
}

function paintShape(context, path, style, outline, selectionRim) {
  if (!outline && style.fill !== "none" && style.fillOpacity > 0) {
    context.globalAlpha = style.opacity * style.fillOpacity;
    context.fillStyle = style.fill;
    context.fill(path);
  }
  if (hasStroke(style)) {
    applyStroke(context, style);
    if (outline && selectionRim) paintSelectionRim(context, selectionRim, () => context.stroke(path));
    context.stroke(path);
  }
  context.globalAlpha = 1;
}

function paintText(context, attributes, children, style, offsetY = 0) {
  const [baseX, baseY] = numbers(attributes, ["x", "y"]);
  context.font = style.font;
  context.textAlign = style.align;
  context.textBaseline = "alphabetic";
  const drawStroke = hasStroke(style);
  const drawFill = style.fill !== "none" && style.fillOpacity > 0;
  let y = baseY + offsetY;

  function draw(label, x, fit = attributes) {
    if (!Number.isFinite(y)) throw new TypeError("Non-finite Canvas text position");
    const scale = textScale(context, label, fit);
    if (scale === 1) { drawAt(label, x, y); return; }
    // Scale around the anchor, rather than the world origin. Canvas maxWidth
    // can choose a smaller font and cannot expand text to SVG's exact length.
    context.save();
    try {
      context.translate(x, y);
      context.scale(scale, 1);
      drawAt(label, 0, 0);
    } finally { context.restore(); }
  }

  function drawAt(label, x, baseline) {
    if (drawStroke && style.strokeFirst) strokeLabel(label, x, baseline);
    if (drawFill) {
      context.globalAlpha = style.opacity * style.fillOpacity;
      context.fillStyle = style.fill;
      context.fillText(label, x, baseline);
    }
    if (drawStroke && !style.strokeFirst) strokeLabel(label, x, baseline);
  }

  function strokeLabel(label, x, baseline) {
    applyStroke(context, style);
    context.strokeText(label, x, baseline);
  }

  if (attributes.textLength != null && children.some(child => child.tag === "tspan")) {
    throw new TypeError("Unsupported Canvas textLength across text spans");
  }
  const direct = textContent(children);
  if (direct) draw(direct, baseX);
  for (const child of children) {
    if (child.tag !== "tspan") continue;
    const [x, dy] = numbers({ x: baseX, dy: 0, ...child.attributes }, ["x", "dy"]);
    y = (child.attributes?.y == null ? y : numbers(child.attributes, ["y"])[0] + offsetY) + dy;
    draw(textContent(child.children), x, child.attributes || {});
  }
  context.globalAlpha = 1;
}

function textScale(context, label, attributes) {
  if (attributes.textLength == null) return 1;
  const length = attributes.textLength;
  const target = Number(length);
  if ((typeof length !== "number" && (typeof length !== "string" || !length.trim())) ||
      !Number.isFinite(target) || target < 0) throw new RangeError("Invalid Canvas textLength");
  // The domain emits spacingAndGlyphs. Reject other layouts through the owning
  // primitive diagnostic instead of silently drawing different glyph positions.
  if (attributes.lengthAdjust !== "spacingAndGlyphs") throw new TypeError("Unsupported Canvas lengthAdjust");
  const width = context.measureText(label).width;
  if (!Number.isFinite(width) || width < 0 || width === 0 && target !== 0) {
    throw new RangeError("Invalid Canvas measured text width");
  }
  const scale = width === 0 ? 1 : target / width;
  if (!Number.isFinite(scale)) throw new RangeError("Non-finite Canvas text scale");
  return scale;
}

function textContent(children = []) {
  return children.filter(child => child.type === "text").map(child => child.value).join("");
}

function hasStroke(style) {
  return style.stroke !== "none" && style.width > 0 && style.strokeOpacity > 0;
}

function applyStroke(context, style) {
  context.globalAlpha = style.opacity * style.strokeOpacity;
  context.strokeStyle = style.stroke;
  context.lineWidth = style.width;
  context.lineCap = style.cap;
  context.lineJoin = style.join;
  context.setLineDash(style.dash);
}
