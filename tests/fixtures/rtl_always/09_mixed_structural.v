module mixed_structural(input clk,a,b,output reg q,output y);
  wire data;
  AND2 u_before(.A(a),.B(b),.Y(data));
  always @(posedge clk) begin q <= data; end
  BUF u_after(.A(q),.Y(y));
endmodule
