module unsupported_recovery(input clk,a,output y);
  reg q;
  initial begin q = 0; end
  always @(posedge clk) begin
    for (integer i = 0; i < 4; i = i + 1) begin q <= a; end
  end
  always @* begin #1 q = a; end
  task ignored_task; begin q = 1; end endtask
  function ignored_function; input a; begin ignored_function = a; end endfunction
  generate if (1) begin : ignored_generate wire unused; end endgenerate
  BUF surviving_cell(.A(a),.Y(y));
endmodule
module surviving_module(input a,output y);
  assign y = a;
endmodule
