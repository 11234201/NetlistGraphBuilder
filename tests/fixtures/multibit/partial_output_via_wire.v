module top(input [15:0] x, output [15:0] y);
  wire [15:0] w;
  child a(.x(x), .y(w));
  assign y[7:0] = w[7:0];
endmodule

module child(input [15:0] x, output [15:0] y);
  assign y = x;
endmodule
