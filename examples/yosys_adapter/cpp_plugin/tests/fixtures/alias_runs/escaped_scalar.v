module adapter_top(input [1:0] a,input b,output y);
wire \sig[3:0] ;
assign \sig[3:0] =a[1]^b;
assign y=\sig[3:0] &a[0];
endmodule
