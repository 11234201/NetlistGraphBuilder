module t(input [7:0] a,b,output [7:0] y,z);
  wire [7:0] sum;
  assign sum=a+b;
  assign y=sum;
  assign z=sum;
endmodule
