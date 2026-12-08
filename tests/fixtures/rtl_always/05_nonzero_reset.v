module nonzero_reset(input clk, rst_n, en, input [7:0] d, output reg [7:0] q);
  always @(posedge clk, negedge rst_n)
    if (rst_n == 1'b0) q <= 8'hA5;
    else if (en) q <= d;
endmodule
