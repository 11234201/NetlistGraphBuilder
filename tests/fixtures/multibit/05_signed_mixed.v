// 脱敏样例 05：有符号/无符号混合 + 常量
// 预期：$signed 传播 signed；LOGICAL_0/1 与 1'b0/1'b1 归一化为常量节点。
module top (
    a, b, y_s, y_u, y_const
);
    input  [7:0] a;
    input  [7:0] b;
    output [8:0] y_s;
    output [8:0] y_u;
    output [8:0] y_const;

    assign y_s[8:0]     = $signed(a[7:0]) + $signed(b[7:0]);
    assign y_u[8:0]     = $unsigned(a[7:0]) + $unsigned(b[7:0]);
    assign y_const[8:0] = { LOGICAL_0, a[7:0] } + { 1'b0, 1'b1, 1'b0, 1'b0, 1'b0, 1'b0, 1'b0, 1'b0, 1'b0 };
endmodule
