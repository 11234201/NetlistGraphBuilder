export function multiDriverSource(size, kind = "inout", name = "top") {
  const drivers = kind === "single" ? 1 : size;
  const loads = kind === "inout" ? 0 : size;
  return [
    `module ${name}(); wire bus;`,
    ...Array.from({ length: drivers }, (_, i) => `tap d${i}(.io(bus));`),
    ...Array.from({ length: loads }, (_, i) => `sink l${i}(.io(bus));`),
    "endmodule",
    `module tap(${kind === "inout" ? "inout" : "output"} io); endmodule`,
    "module sink(input io); endmodule"
  ].join("\n");
}
