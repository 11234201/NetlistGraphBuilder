module comb_defaults(input en,input [3:0] a,b,output reg [3:0] y);
  always_comb begin
    y = a;
    if (en) y = b;
  end
endmodule
