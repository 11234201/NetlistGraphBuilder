module adapter_top(input [1:0] a,output y);
wire [1:0] w;
assign w=a;
assign y=^w;
endmodule
