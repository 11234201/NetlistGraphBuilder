const HIT_AREA_CLASSES = /(?:^|\s)(?:wire-hit-area|bus-adapter-hit|bus-adapter-common-hit)(?:\s|$)/;
const SECONDARY_TEXT_CLASSES = /(?:^|\s)(?:wire-label|pin-label|node-meta|timing-badge|bus-tap-label)(?:\s|$)/;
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

    function visit(primitive, parentClass) {
      const { tag, attributes = {}, children = [] } = primitive;
      if (tag === "title" || tag === "desc" || HIT_AREA_CLASSES.test(attributes.class)) return;
      if (tag === "g") {
        const groupClass = primitive === root ? rootClass : combineClasses(parentClass, attributes.class);
        for (const child of children) visit(child, groupClass);
        return;
      }
      const role = options.accept?.(attributes, tag) ?? (options.accept ? false : "base");
      if (!role || (tag === "text" && (options.hideText || (options.secondaryText === false && SECONDARY_TEXT_CLASSES.test(attributes.class))))) return;
      if (!options.groupClass && role === "base" && attributes.class === "node-selection-outline") return;
      const style = readStyle(primitive, parentClass, wireWidth, role, options.groupClass);
      if (!style.visible) return;
      if (tag === "text") paintText(context, attributes, children, style);
      else paintShape(context, readPath(primitive), style, role === "outline");
    }

    visit(root, rootClass);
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
      const attributes = role === "pin" ? { ...primitive.attributes, class: combineClasses(primitive.attributes?.class, "is-selected") }
        : primitive.attributes;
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

function paintShape(context, path, style, outline) {
  if (!outline && style.fill !== "none" && style.fillOpacity > 0) {
    context.globalAlpha = style.opacity * style.fillOpacity;
    context.fillStyle = style.fill;
    context.fill(path);
  }
  if (hasStroke(style)) {
    applyStroke(context, style);
    context.stroke(path);
  }
  context.globalAlpha = 1;
}

function paintText(context, attributes, children, style) {
  const [baseX, baseY] = numbers(attributes, ["x", "y"]);
  context.font = style.font;
  context.textAlign = style.align;
  context.textBaseline = "alphabetic";
  const drawStroke = hasStroke(style);
  const drawFill = style.fill !== "none" && style.fillOpacity > 0;
  let y = baseY;

  function draw(label, x) {
    if (drawStroke && style.strokeFirst) strokeLabel(label, x);
    if (drawFill) {
      context.globalAlpha = style.opacity * style.fillOpacity;
      context.fillStyle = style.fill;
      context.fillText(label, x, y);
    }
    if (drawStroke && !style.strokeFirst) strokeLabel(label, x);
  }

  function strokeLabel(label, x) {
    applyStroke(context, style);
    context.strokeText(label, x, y);
  }

  const direct = textContent(children);
  if (direct) draw(direct, baseX);
  for (const child of children) {
    if (child.tag !== "tspan") continue;
    const [x, dy] = numbers({ x: baseX, dy: 0, ...child.attributes }, ["x", "dy"]);
    y = (child.attributes?.y == null ? y : numbers(child.attributes, ["y"])[0]) + dy;
    draw(textContent(child.children), x);
  }
  context.globalAlpha = 1;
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
