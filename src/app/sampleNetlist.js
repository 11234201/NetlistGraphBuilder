// Kept in sync with examples/two_equivalent_style_modules.v by sample_examples.test.js.
export const sampleNetlist = String.raw`// Independently composed teaching example (2026-12-01), not a synthesized design.
// Both modules compute y = ~(a & b & c) ^ probe[1].
// Cell interfaces follow the public Nangate Open Cell Library naming convention.
module compare_demo(input a, input b, input c, input \probe[1] , output y);
  wire joined;
  NAND3_X1 u_join (.A1(a), .A2(b), .A3(c), .ZN(joined));
  XOR2_X1 u_parity (.A(joined), .B(\probe[1] ), .Z(y));
endmodule

module compare_demo_Flex(input a, input b, input c, input \probe[1] , output y);
  wire positive, joined, result;
  AND3_X1 u_product (.A1(a), .A2(b), .A3(c), .ZN(positive));
  INV_X1 u_invert (.A(positive), .ZN(joined));
  XOR2_X1 u_mix (.A(joined), .B(\probe[1] ), .Z(result));
  assign y = result;
endmodule
`;
