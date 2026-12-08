module comb_priority(input [1:0] sel, input [7:0] a,b,c, output reg [7:0] y);
  always @(*) begin
    if (sel[1]) y = a + 8'd1;
    else if (sel[0]) y = b;
    else y = c;
  end
endmodule
