module explicit_hold(input clk,en,d,output reg q);
  always @(posedge clk) if (en) q <= d; else q <= q;
endmodule
