import assert from "node:assert/strict";
import test from "node:test";
import { parseVerilog } from "../../src/parser/verilogParser.js";
import { createModuleConnectionResolver } from "../../src/netlist/connection_resolver.js";
import { getPinConnectionEndpoints, getPinConnectionIssue } from "../../src/netlist/pin_connections.js";
import { getPinNetReferences } from "../../src/netlist/model.js";

const parse = (source) => parseVerilog(source).modules[0];
const names = (endpoints) => endpoints.map((endpoint) => endpoint.name);

test("bare vector outputs and selected loads share ordered physical identities", () => {
  const module = parse("module t(input a,b,s,output z); wire [1:0] w; MUX u(.A({a,b}),.S(s),.Y(w)); BUF v(.A(w[0]),.Y(z)); endmodule");
  const original = JSON.stringify(module), resolver = createModuleConnectionResolver(module);
  const output = getPinConnectionEndpoints(module.cells[0].pins[2], resolver);
  assert.deepEqual(names(output), ["w[1]", "w[0]"]);
  assert.deepEqual(output.map((endpoint) => endpoint.pin), ["Y{1}", "Y{0}"]);
  assert.equal(names(resolver.getPinEndpoints(module.cells[1].pins[0]))[0], output[1].name);
  assert.equal(resolver.getPinWidth(module.cells[0].pins[0]), 2);
  assert.equal(JSON.stringify(module), original);
  assert.ok(!module.nets.some((net) => net.name === "w[0]"));
});

test("escaped scalar alias and a selected output bit remain distinct until assign mapping", () => {
  const module = parse(String.raw`module t(input d,output [1:0] q); wire \q[0] ;
    BUF u(.A(d),.Y(\q[0] )); assign q[0]=\q[0] ; endmodule`);
  const assign = module.assigns[0], resolver = createModuleConnectionResolver(module);
  assert.equal(assign.lhs, assign.rhs); // Legacy text fields are intentionally retained.
  assert.equal(assign.lhsConnection.rootName, "q");
  assert.equal(assign.rhsConnection.rootName, "q[0]");
  const [mapping] = resolver.getAssignEndpoints(assign);
  assert.equal(mapping.lhs.name, "q[0]");
  assert.equal(mapping.rhs.name, "\\q[0]");
  assert.equal(resolver.getPinEndpoints(module.cells[0].pins[1])[0].name, mapping.rhs.name);
  assert.equal(resolver.getPortEndpoints(module.ports[1])[1].name, mapping.lhs.name);
});

test("an escaped base followed by a selector is not an escaped bracket-containing scalar", () => {
  const module = parse(String.raw`module t(input [1:0] a,input \a[0] ,output y,z);
    BUF u(.A(\a [0]),.Y(y)); BUF v(.A(\a[0] ),.Y(z)); endmodule`);
  const resolver = createModuleConnectionResolver(module);
  assert.equal(resolver.getPinEndpoints(module.cells[0].pins[0])[0].name, "a[0]");
  assert.equal(resolver.getPinEndpoints(module.cells[1].pins[0])[0].name, "\\a[0]");
});

test("unambiguous escaped scalar and legacy concat enumeration preserve canonical keys", () => {
  const module = parse(String.raw`module t(input a,output y); wire \state[0] ;
    BUF u(.A(a),.Y(\state[0] )); X v(.A({\state[0] ,a}),.Y(y)); endmodule`);
  const pin = module.cells[1].pins[0], resolver = createModuleConnectionResolver(module);
  assert.deepEqual(names(getPinNetReferences(pin)), ["state[0]", "a"]);
  assert.deepEqual(names(resolver.getPinEndpoints(pin)), ["state[0]", "a"]);
});

test("ascending and descending references map by sequence position, including negative indices", () => {
  const module = parse("module t(input [0:2] a,output [4:2] y); assign y[4:2]=a; wire [-1:-3] n; endmodule");
  const resolver = createModuleConnectionResolver(module);
  assert.deepEqual(resolver.getAssignEndpoints(module.assigns[0]).map(({ lhs, rhs }) => [lhs.name, rhs.name]),
    [["y[4]", "a[0]"], ["y[3]", "a[1]"], ["y[2]", "a[2]"]]);
  assert.deepEqual(names(resolver.getReferenceEndpoints({ kind: "reference", name: "n", rootName: "n" })), ["n[-1]", "n[-2]", "n[-3]"]);
});

test("cell references keep huge source IR compact and width queries consume no detail", () => {
  const module = parse("module t(input [65535:0] a,output y); X u(.A(a[65535:0]),.Y(y)); endmodule");
  assert.equal(module.nets.length, 2);
  const resolver = createModuleConnectionResolver(module), pin = module.cells[0].pins[0];
  assert.equal(resolver.getPinWidth(pin), 65536);
  assert.equal(resolver.materializedBits, 0);
  const endpoints = resolver.getPinEndpoints(pin);
  assert.equal(endpoints.length, 1);
  assert.equal(endpoints[0].width, 65536);
  assert.equal(endpoints[0].materializationLimited, true);
  assert.equal(getPinConnectionIssue(pin, endpoints), null);
  assert.ok(resolver.diagnostics.some((entry) => entry.code === "vector-width-limit" && entry.reason === "bit-detail-budget" &&
    entry.operation === "netlist.connections.resolve" && entry.moduleName === "t" && entry.net === "a" && entry.span.line === 1));
  const count = resolver.diagnostics.length;
  resolver.getPinEndpoints(pin);
  assert.equal(resolver.diagnostics.length, count);
});

test("cumulative detail budgets keep all uses of a signal consistent and are order invariant", () => {
  const module = parse("module t(input [1023:0] a,b,output y,z); X u(.A(a),.B(a[0]),.Y(y)); X v(.A(b),.B(b[0]),.Y(z)); endmodule");
  const first = createModuleConnectionResolver(module, { maximumMaterializedBits: 2050 });
  const second = createModuleConnectionResolver({ ...module, ports: [...module.ports].reverse(), cells: [...module.cells].reverse() }, { maximumMaterializedBits: 2050 });
  const summarize = (resolver) => module.cells.map((cell) => [cell.instance,
    resolver.getPinEndpoints(cell.pins[0]).map((endpoint) => [endpoint.name, Boolean(endpoint.unresolved)])]);
  assert.deepEqual(summarize(first), summarize(second));
  assert.equal(first.getPinEndpoints(module.cells[0].pins[0]).length, 1024);
  assert.equal(first.getPortEndpoints(module.ports[0]).length, 1024);
  assert.equal(first.getPinEndpoints(module.cells[1].pins[0])[0].materializationLimited, true);
  assert.equal(first.getPortEndpoints(module.ports[1])[0].materializationLimited, true);
  const compactBit = first.getPinEndpoints(module.cells[1].pins[1])[0];
  assert.equal(compactBit.unresolved, undefined);
  assert.equal(compactBit.compactRange, true);
  assert.equal(compactBit.materializationLimited, true);
  assert.equal(compactBit.name, "b[0]");
  assert.equal(compactBit.width, 1);
  assert.equal(first.getReferenceEndpoints({ kind: "reference", name: "b[0]" })[0].name, "b[0]");
  assert.equal(first.materializedBits, 2048);
});

test("pure whole-bus connections preserve legacy endpoints and safely represent 65537 bits", () => {
  const module = parse("module t(input [65536:0] a,output [65536:0] y); X u(.A(a),.Y(y)); endmodule");
  const resolver = createModuleConnectionResolver(module);
  assert.equal(resolver.getPinWidth(module.cells[0].pins[0]), 65537);
  assert.equal(resolver.getPinEndpoints(module.cells[0].pins[0]).length, 1);
  assert.equal(resolver.getPinEndpoints(module.cells[0].pins[0])[0].unresolved, undefined);
  assert.equal(resolver.getPortEndpoints(module.ports[0])[0].name, "a");
  assert.equal(resolver.getPortEndpoints(module.ports[0])[0].width, 65537);
  assert.equal(resolver.materializedBits, 0);
  assert.deepEqual(resolver.diagnostics, []);
});

test("repeated explicit bit references spend only the budget of implicit detail expansion", () => {
  const module = parse("module t(input [1:0] a); BUF u (.A(a[0])); endmodule");
  const original = module.cells[0];
  const cells = Array.from({ length: 4200 }, (_, index) => ({
    ...original, instance: `u${index}`, pins: original.pins.map((pin) => ({ ...pin }))
  }));
  const resolver = createModuleConnectionResolver({ ...module, cells }, { maximumMaterializedBits: 2 });
  assert.equal(resolver.getPortEndpoints(module.ports[0]).length, 2);
  for (const cell of cells) {
    const [endpoint] = resolver.getPinEndpoints(cell.pins[0]);
    assert.equal(endpoint.unresolved, undefined);
    assert.equal(endpoint.name, "a[0]");
  }
  assert.equal(resolver.materializedBits, 2);
  assert.deepEqual(resolver.diagnostics, []);
});

test("unsupported, empty and invalid ranges have different bounded outcomes", () => {
  const module = parse("module t(input [0:3] a,output y); X u(.A(a+1),.B(),.C(a[3:0]),.Y(y)); endmodule");
  const resolver = createModuleConnectionResolver(module), [unsupported, empty, invalid] = module.cells[0].pins;
  assert.equal(resolver.getPinWidth(unsupported), null);
  assert.equal(resolver.getPinEndpoints(unsupported)[0].connectionIssue, "unsupported-pin-expression");
  assert.deepEqual(resolver.getPinEndpoints(empty), []);
  assert.equal(resolver.getPinWidth(empty), null);
  assert.equal(resolver.getPinWidth(invalid), null);
  assert.equal(resolver.getPinEndpoints(invalid)[0].unresolved, true);
  assert.ok(resolver.diagnostics.some((entry) => entry.code === "vector-range-invalid" && entry.reason === "invalid-vector-selection"));
});

test("declarations after instances resolve like declarations before instances without mutating either", () => {
  const sources = [
    "module t(input a,b,output y); wire [1:0] n; X u(.A({a,b}),.Y(n)); BUF v(.A(n[0]),.Y(y)); endmodule",
    "module t(input a,b,output y); BUF v(.A(n[0]),.Y(y)); X u(.A({a,b}),.Y(n)); wire [1:0] n; endmodule"
  ];
  const results = sources.map((source) => {
    const module = parse(source), original = JSON.stringify(module), resolver = createModuleConnectionResolver(module);
    const facts = module.cells.toSorted((a, b) => a.instance.localeCompare(b.instance)).map((cell) =>
      cell.pins.map((pin) => [pin.pin, names(resolver.getPinEndpoints(pin))]));
    assert.equal(JSON.stringify(module), original);
    return facts;
  });
  assert.deepEqual(results[0], results[1]);
});
