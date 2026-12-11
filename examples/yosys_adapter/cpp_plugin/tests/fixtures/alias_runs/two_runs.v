module adapter_top(input [3:0] a,input b,output y);
wire [3:0] w;
assign w[0]=a[0];
assign w[1]=a[1]^b;
assign w[2]=a[2];
assign w[3]=a[3]^b;
assign y=&w;
endmodule
