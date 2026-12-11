module adapter_top(input [3:6] a,input b,output y);
wire [3:6] w;
assign w[6]=a[6];
assign w[5]=a[5]^b;
assign w[4]=a[4];
assign w[3]=a[3]^b;
assign y=&w;
endmodule
