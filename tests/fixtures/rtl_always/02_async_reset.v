module async_reset(input clk, rst_n, input [7:0] d, output logic [7:0] q);
  always_ff @(posedge clk or negedge rst_n) begin : registers
    if (!rst_n) q <= 8'd0;
    else q <= d;
  end
endmodule
