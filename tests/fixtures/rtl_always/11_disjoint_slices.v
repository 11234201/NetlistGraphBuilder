module disjoint_slices(input clk,input [7:0] d,output reg [7:0] q);
  always @(posedge clk) begin
    q[7:4] <= d[7:4];
    q[3:0] <= d[3:0];
  end
endmodule
