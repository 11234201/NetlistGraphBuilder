// Focus on a. The low byte feeds two loads and has no driver.
module top(input [7:0] x, output [15:0] y);
  wire [7:0] b_out;
  module_a a(.y({b_out, y[7:0]}));
  module_b b(.x(x), .y(b_out));
endmodule

module module_a(input [15:0] y);
  wire parity;
  assign parity = ^y;
endmodule

module module_b(input [7:0] x, output [7:0] y);
  assign y = x;
endmodule
