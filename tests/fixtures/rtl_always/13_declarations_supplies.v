module declarations_supplies #(parameter W = 8)(input clk,output [W-1:0] y);
  reg signed [W-1:0] q, other;
  logic unsigned [W-1:0] data;
  supply0 [W-1:0] ground_bus;
  supply1 [W-1:0] power_bus;
  reg [3:0] initialized = 4'd0;
  always @(posedge clk) q <= power_bus;
  assign y = q;
endmodule
