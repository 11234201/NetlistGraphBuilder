module incomplete_comb(input en,a,output reg y);
  always @* if (en) y = a;
endmodule
