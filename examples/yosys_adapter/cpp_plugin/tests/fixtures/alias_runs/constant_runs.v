module adapter_top(input [1:0] a,input b,output y);
wire [3:0] w;
assign w[0]=1'b0;
assign w[1]=a[1]^b;
assign w[2]=1'bz;
assign w[3]=a[0]^b;
assign y=^w;
endmodule
