`define DRIVE_Y
module top(input [7:0] x, output [15:0] y);
  wire [7:0] b_out;
  module_a a(.y({b_out, y[7:0]}));
  module_b b(.x(x), .y(b_out));
endmodule

module module_a(
`ifdef DRIVE_Y
  output [15:0] y
`else
  input [15:0] y
`endif
);
`ifdef DRIVE_Y
  assign y = 16'h1234;
`else
  wire parity;
  assign parity = ^y;
`endif
endmodule

module module_b(input [7:0] x, output [7:0] y);
  assign y = x;
endmodule
