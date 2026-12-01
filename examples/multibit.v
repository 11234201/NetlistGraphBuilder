// Independently composed packed-port, hierarchy and register example (2026-12-01).
module packed_pipeline(input [0:0] a_in, input [0:0] b_in,
    input [0:0] select_in, input clk, input rst_n, output [0:0] y_out);
  wire selected;
  packed_selector u_select (.a(a_in[0]), .b(b_in[0]), .choose(select_in[0]), .y(selected));
  DFFR_X1 \result_reg[0] (.CK(clk), .D(selected), .RN(rst_n), .Q(y_out[0]));
endmodule

module packed_selector(input a, input b, input choose, output y);
  wire [0:0] choice;
  wire selected;
  assign choice[0] = choose;
  MUX2_X1 u_mux (.A(a), .B(b), .S(choice[0]), .Z(selected));
  BUF_X1 u_output (.A(selected), .Z(y));
endmodule
