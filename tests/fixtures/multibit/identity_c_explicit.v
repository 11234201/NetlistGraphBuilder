module t(input [7:0] a,b,output [3:0] y,output [7:0] z);
// net: y, type = attr, tag = Y
// net: b, type = attr, tag = B
// net: z, type = attr, tag = Z
assign y=a[3:0];
assign z=b;
endmodule
