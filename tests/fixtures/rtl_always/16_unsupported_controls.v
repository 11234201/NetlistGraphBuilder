module unsupported_clocks(input clk_a,clk_b,d,output reg q);
  always @(posedge clk_a or posedge clk_b) q <= d;
endmodule
module unsupported_casez(input [1:0] sel,input d,output reg q);
  always @* casez (sel) 2'b?1: q = d; default: q = 0; endcase
endmodule
module unsupported_wait(input ready,d,output reg q);
  always @* begin wait (ready) q = d; end
endmodule
module unsupported_event(input clk,d,output reg q);
  always @* begin @(posedge clk) q = d; end
endmodule
