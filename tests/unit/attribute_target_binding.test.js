import assert from "node:assert/strict";
import test from "node:test";
import { createModuleConnectionResolver } from "../../src/netlist/connection_resolver.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

test("attribute selectors and escaped roots with identical printed suffixes bind to distinct declarations", () => {
  const [module] = parseVerilog(String.raw`module t(input [3:0] data, input \data[1] , input \data[2:1] );
    // port: data[1], type = attr, tag=bit
    // port: \data[1] , type = attr, tag=scalar
    // port: \data [2:1], type = attr, tag=slice
    // port: \data[2:1] , type = attr, tag=literal
    // net: data[1], type = attr, tag=net_bit
    // net: \data[1] , type = attr, tag=net_scalar
    // net: data[2:1], type = attr, tag=net_slice
    // net: \data[2:1] , type = attr, tag=net_literal
  endmodule`).modules;
  for (const [declarations, prefix] of [[module.ports, ""], [module.nets, "net_"]]) {
    const attrs = name => declarations.find(item => item.name === name).attributes;
    assert.deepEqual(attrs("data").map(({ value, targetRange, bitTarget }) => [value, targetRange, bitTarget]), [
      [prefix + "bit", { left: 1, right: 1 }, "data[1]"],
      [prefix + "slice", { left: 2, right: 1 }, undefined]
    ]);
    for (const [name, value] of [["data[1]", "scalar"], ["data[2:1]", "literal"]]) {
      assert.deepEqual(attrs(name).map(entry => entry.value), [prefix + value]);
      assert.equal(Object.hasOwn(attrs(name)[0], "targetRange"), false);
      assert.equal(Object.hasOwn(attrs(name)[0], "bitTarget"), false);
    }
  }
});

test("bit endpoints filter a range in either order and retain source order and legacy targets", () => {
  const [module] = parseVerilog(String.raw`module t(input [0:3] \a.b );
    // port: \a.b , type = attr, tag=all
    // port: \a.b [0:1], type = attr, tag=low, tag=low
    // port: \a.b[3:2] , type = attr, tag=high
    // port: \a.b[1] , type = attr, tag=one
  endmodule`).modules;
  const [port] = module.ports;
  assert.deepEqual(port.attributes[0], { category: "attr", key: "tag", rawValue: "all", value: "all", line: 2 });
  assert.deepEqual(port.attributes.map(entry => entry.targetRange), [
    undefined, { left: 0, right: 1 }, { left: 0, right: 1 }, { left: 3, right: 2 }, { left: 1, right: 1 }
  ]);
  port.attributes.push({ key: "tag", value: "legacy", bitTarget: "a.b[2]" });
  const original = structuredClone(module);
  const bits = createModuleConnectionResolver(module, { connectionMode: "bits" }).getPortEndpoints(port);
  assert.deepEqual(bits.map(endpoint => endpoint.attributes.map(entry => entry.value)), [
    ["all", "low", "low"], ["all", "low", "low", "one"], ["all", "high", "legacy"], ["all", "high"]
  ]);
  const [bus] = createModuleConnectionResolver(module, { connectionMode: "bus" }).getPortEndpoints(port);
  assert.deepEqual(bus.attributes, port.attributes);
  assert.deepEqual(module, original);
});

test("negative indices intersect the declared port and invalid selectors cannot become root annotations", () => {
  const [module] = parseVerilog(`module t(input [-1:-4] a);
    // port: a, type = attr, tag=root
    // port: a[-2:-3], type = attr, tag=middle
    // port: a[-4:-7], type = attr, tag=last
    // port: a[-8:-9], type = attr, tag=outside
    // port: a[9007199254740993:-1], type = attr, tag=unsafe
    // port: a[-1:-4], type = attr, tag=all
  endmodule`).modules;
  const [port] = module.ports;
  assert.deepEqual(port.attributes.map(entry => entry.value), ["root", "middle", "last", "outside", "all"]);
  const tags = endpoint => endpoint.attributes.map(entry => entry.value);
  const bits = createModuleConnectionResolver(module, { connectionMode: "bits" }).getPortEndpoints(port);
  assert.deepEqual(bits.map(tags), [
    ["root", "all"], ["root", "middle", "all"], ["root", "middle", "all"], ["root", "last", "all"]
  ]);
  assert.equal(bits[1].attributes, bits[2].attributes);
  for (const options of [{ connectionMode: "bus" }, { connectionMode: "bits", maximumMaterializedBits: 0 }]) {
    const [compact] = createModuleConnectionResolver(module, options).getPortEndpoints(port);
    assert.deepEqual(tags(compact), ["root", "middle", "last", "all"]);
  }
});

test("materializing a port reads sparse annotations by entry, not by entry times bit count", () => {
  const [module] = parseVerilog("module t(input [4095:0] a); endmodule").modules;
  const [port] = module.ports;
  let reads = 0;
  port.attributes = Array.from({ length: 4096 }, (_, index) => ({
    key: "tag", value: index, get targetRange() { reads++; return { left: index, right: index }; }
  }));
  const bits = createModuleConnectionResolver(module, { connectionMode: "bits" }).getPortEndpoints(port);
  assert.equal(bits.length, 4096);
  assert.ok(reads <= port.attributes.length * 3);
  for (const bit of bits) assert.deepEqual(bit.attributes.map(entry => entry.value), [bit.bitIndex]);
});
