module polarity_mismatch(input clk,rst_n,d,output reg q);
  always @(posedge clk or negedge rst_n) if (rst_n) q <= 0; else q <= d;
endmodule
module mixed_assignment(input clk,a,b,output reg q);
  always @(posedge clk) begin q = a; q <= b; end
endmodule
module sequential_overwrite(input a,b,output reg x,y);
  always_comb begin x = a; y = x; x = b; end
endmodule
module overlapping_drivers(input clk,input [7:0] a,b,output reg [7:0] q);
  always @(posedge clk) q[7:2] <= a[7:2];
  always @(posedge clk) q[4:0] <= b[4:0];
endmodule
