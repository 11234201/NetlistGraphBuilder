module register(input clk, input d, output reg q);
always @(posedge clk) q <= d ^ q;
endmodule
module enabled(input clk, input d, input en, output reg q);
always @(posedge clk) if (en) q <= d;
endmodule
module latch(input d, input en, output reg q);
always @* if (en) q <= d;
endmodule
module shift(input a,output [7:0] y); assign y={y[6:0],a}; endmodule
module feedback(output [7:0] y); assign y={y[6:0],y[7]^y[0]}; endmodule
module mutual(input a, output y,z); assign y=~z; assign z=a & y; endmodule
module self(output q); assign q=~q; endmodule
module alias_loop(output q); wire a; assign a=q; assign q=a; endmodule
module ring(input clk,output reg a,b); always @(posedge clk) begin a<=b; b<=a; end endmodule
module mixed(input clk, input d, output reg q,output y,z);always @(posedge clk) q <= q ^ d; assign y=~z; assign z=y & q; endmodule
