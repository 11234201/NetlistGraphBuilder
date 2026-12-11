(* blackbox *)
module adapter_blackbox(input [4:0] D, input EN, output [4:0] Q, output NC);
endmodule

module adapter_child #(parameter WIDTH = 4)
    (input [WIDTH-1:0] a, b, output [WIDTH-1:0] y, output unused);
    wire [WIDTH-1:0] sum = a + b;
    assign y = (a & b) ^ sum;
    assign unused = 1'bz;
endmodule

module adapter_top(input clk, input sel, input [7:0] a, b, output reg [7:0] y);
    wire [3:0] lo, hi;
    wire [1:0] tiny;
    wire [4:0] opaque;
    wire [3:0] sig;
    wire \sig[3:0] ;
    assign sig = a[3:0];
    assign \sig[3:0] = a[0] ^ b[0];
    adapter_child #(.WIDTH(4)) u_left(.a(a[7:4]), .b({1'b0,b[3:1]}), .y(lo), .unused());
    adapter_child #(.WIDTH(4)) u_repeat(.a(a[3:0]), .b(b[3:0]), .y(hi), .unused());
    adapter_child #(.WIDTH(2)) u_small(.a(a[1:0]), .b({1'bz,1'b0}), .y(tiny), .unused());
    adapter_blackbox u_blackbox(.D({1'b0,a[3:1],1'bz}), .EN(sel), .Q(opaque), .NC());
    always @(posedge clk)
        y <= {hi,lo} ^ {3'b0,opaque} ^ {6'b0,tiny} ^ {7'b0,\sig[3:0] };
endmodule
