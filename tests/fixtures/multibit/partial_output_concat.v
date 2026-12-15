module top(input [15:0] x, output [15:0] y);
  wire [7:0] unused;
  child a(.x(x), .y({unused, y[7:0]}));
endmodule

module child(input [15:0] x, output [15:0] y);
  assign y = x;
endmodule
