// 脱敏样例 07：层次模块 + 多 bit 端口
// 预期：子模块实例作为 module 节点；子模块内部多 bit 算子可下钻查看。
module top (
    a, b, s, y
);
    input  [7:0] a;
    input  [7:0] b;
    input        s;
    output [7:0] y;

    wire [7:0] mid;

    sub u_sub (.a(a[7:0]), .b(b[7:0]), .s(s), .y(mid[7:0]));
    assign y[7:0] = mid[7:0];
endmodule

module sub (
    a, b, s, y
);
    input  [7:0] a;
    input  [7:0] b;
    input        s;
    output [7:0] y;

    assign y[7:0] = s ? a[7:0] : b[7:0];
endmodule
