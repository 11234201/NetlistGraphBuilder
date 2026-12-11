export function createMultibitRouteScaleSource() {
  const cellCount = 2000, width = 40;
  const connection = Array.from({ length: width }, (_, index) => `a[${index * 13 % width}]`).join(",");
  return [
    "module wide(input [39:0] a, output [39:0] y);",
    ...Array.from({ length: cellCount - 1 }, (_, index) => `wire [39:0] w${index};`),
    ...Array.from({ length: cellCount }, (_, index) =>
      `OP_BUF u${index}(.A({${connection}}),.Y(${index === cellCount - 1 ? "y" : `w${index}`}));`),
    "endmodule"
  ].join("\n");
}
