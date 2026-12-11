module adapter_top(input [1:0] a,b,output y);
wire [1:0] w;
assign w=a^b;
assign y=&w;
endmodule
