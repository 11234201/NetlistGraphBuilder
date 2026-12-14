import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { createModuleConnectivityTemplate } from "../../src/domains/netlist/hierarchy_connectivity.js";
import { buildWorkspaceGraph } from "../../src/domains/netlist/netlist_graph_projection.js";
import { parseVerilog } from "../../src/parser/verilogParser.js";

// Keep the packed data and select concatenations emitted by write_verilog -noexpr.
const netlist = String.raw`module top(input [3:0] a,b,c,input [1:0] s, output [3:0] m,p);
  \$pmux #(.S_WIDTH(32'd2),.WIDTH(32'd4)) u(.A(c),.B({a,b}),.S({s[1],s[0]}),.Y(p));
  \$mux #(.WIDTH(32'd4)) v(.A(b),.B(a),.S(s[0]),.Y(m));
endmodule`;

function selectors(text, mode) {
  const [module] = parseVerilog(text).modules;
  const graph = buildWorkspaceGraph(module, { connectionMode: mode });
  const template = createModuleConnectivityTemplate(module);
  const cells = graph.nodes.filter(node => node.kind === "cell");
  for (const node of cells) {
    const leaf = template.cellByInstance.get(node.ref.instance);
    assert.equal(leaf.semantics.kind, node.gateKind, node.ref.type);
    assert.deepEqual(leaf.operatorInfo, node.operatorInfo, node.ref.type);
  }
  return cells;
}

function checkSelectors(text) {
  for (const [mux, pmux] of [["$mux", "$pmux"], ["xxx_MUX", "xxx_PMUX"], ["WORD_MUX", "WORD_PMUX"]]) {
    const exact = mux === "$mux";
    const wrapped = exact ? text : text.replace("\\$mux ", mux + " ").replace("\\$pmux ", pmux + " ");
    for (const mode of ["bits", "buses"]) {
      const cells = selectors(wrapped, mode);
      for (const type of [mux, pmux]) {
        const node = cells.find(cell => cell.ref.type === type);
        assert.ok(node, type);
        const packed = type === pmux, info = node.operatorInfo;
        assert.equal(node.gateKind, packed ? "pmux" : "mux");
        assert.equal(info.ports.find(port => port.name === "S").role, "select");
        assert.equal(node.pinDirections.S.role, "select");
        assert.equal(info.interfaceStatus, packed && !exact ? "unknown" : "verified");
        assert.equal(info.provenance, exact ? "premapped" : packed ? "candidate" : "gate");
        assert.deepEqual(Object.fromEntries(info.ports.map(port => [port.name, port.actualWidth])),
          { A: 4, B: packed ? 8 : 4, S: packed ? 2 : 1, Y: 4 });
        if (packed) assert.equal(info.properties.branchOrder?.value, exact ? "lsb-first" : undefined);
      }
    }
  }
}

test("unconfigured pre-map selectors keep their interfaces when wrapped without inheriting RTLIL evidence", () => {
  checkSelectors(netlist);
});

test("RTLIL near matches, incomplete parameters and open inputs cannot establish a verified PMUX", () => {
  const pmux = text => selectors(text, "buses").find(cell => cell.ref.instance === "u");
  for (const type of ["$PMUX", "$pmux_extra"]) {
    const node = pmux(netlist.replace("$pmux", type));
    assert.equal(node.ref.type, type);
    assert.equal(node.gateKind, "blackbox", type);
    assert.equal(node.operatorInfo, undefined, type);
  }
  for (const [change, status, reason] of [
    [netlist.replace(".S_WIDTH(32'd2),", ""), "unknown", "yosys-parameter-unresolved:S_WIDTH"],
    [netlist.replace(".A(c)", ".A()"), "unknown", "pin-width-unknown"]
  ]) {
    const info = pmux(change).operatorInfo;
    assert.equal(info.interfaceStatus, status);
    assert.ok(info.diagnostics.some(item => item.reason === reason));
  }
  assert.equal(pmux(netlist.replace("32'd2", "32'd3")).operatorInfo.interfaceStatus, "mismatch");
});

test("standard RTLIL comparison and unary names require exact spelling and parameter evidence", () => {
  for (const [type, kind, binary] of [["$eq", "eq", true], ["$logic_not", "logic_not"], ["$not", "inv"]]) {
    const source = `module top(input [1:0] a,b,output y);
      \\${type} #(.A_WIDTH(2),.A_SIGNED(0),${binary ? ".B_WIDTH(2),.B_SIGNED(0)," : ""}.Y_WIDTH(1))
        u(.A(a),${binary ? ".B(b)," : ""}.Y(y)); endmodule`;
    for (const mode of ["bits", "buses"]) {
      const read = text => selectors(text, mode)[0];
      const node = read(source);
      assert.equal(node.gateKind, kind);
      assert.equal(node.operatorInfo.interfaceStatus, "verified");
      assert.equal(node.operatorInfo.signed, false);
      assert.equal(read(source.replace(".A_WIDTH(2)", ".A_WIDTH(3)")).operatorInfo.interfaceStatus, "mismatch");
      assert.equal(read(source.replace(".A_SIGNED(0),", "")).operatorInfo.interfaceStatus, "unknown");
      for (const near of [type.toUpperCase(), type + "_extra"]) assert.equal(read(source.replace(type, near)).gateKind, "blackbox");
    }
  }
});

if (process.env.NGB_YOSYS_BINARY) {
  for (const stage of ["proc", "proc; opt"]) {
    test(`unconfigured Yosys ${stage} selectors survive an actual write_verilog round trip`, () => {
      const input = `read_verilog <<EOF
module top(input [3:0] a,b,c, input [1:0] s, output [3:0] m, output reg [3:0] p);
  assign m = s[0] ? a : b;
  always @* case (s) 0: p = a; 1: p = b; default: p = c; endcase
endmodule
EOF
${stage}
write_verilog -noexpr -noattr
`;
      const text = execFileSync(process.env.NGB_YOSYS_BINARY, ["-q", "-s", "-"],
        { input, encoding: "utf8", timeout: 10000 });
      checkSelectors(text);
      const cells = selectors(text, "buses");
      for (const type of ["$eq", "$logic_not"]) {
        const node = cells.find(cell => cell.ref.type === type);
        assert.equal(node?.gateKind, type.slice(1), type);
        assert.equal(node.operatorInfo.interfaceStatus, "verified", type);
      }
    });
  }
}
