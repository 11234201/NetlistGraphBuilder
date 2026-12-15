module t(input [7:0] a,b,input [3:0] c,output [7:0] y);
// net: sum, type = attr, bus_tag = real_sum
// net: sum[7:4], type = attr, hi_tag = high_only
// net: y, type = attr, out_tag = real_y
wire [7:0] sum;
assign sum=a+b;
assign y={sum[3:0],c};
endmodule
