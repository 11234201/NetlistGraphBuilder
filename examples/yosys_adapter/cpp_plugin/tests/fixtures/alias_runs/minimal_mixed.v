module adapter_top(input [1:0] a,input b,output y);
wire [1:0] w;
assign w[0]=a[0];
assign w[1]=a[1]^b;
assign y=&w;
endmodule
