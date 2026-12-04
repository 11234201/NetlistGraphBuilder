// 脱敏样例 04：拼接 / 复制 / 切片
// 预期：拼接宽度 = 各项之和；复制宽度 = n * item；切片作为总线 slice。
module top (
    a, b, c, y_concat, y_rep, y_slice
);
    input  [7:0] a;
    input  [3:0] b;
    input        c;
    output [12:0] y_concat;
    output [23:0] y_rep;
    output [3:0]  y_slice;

    assign y_concat[12:0] = { a[7:0], b[3:0], c };
    assign y_rep[23:0]    = { 3{ a[7:0] } };
    assign y_slice[3:0]   = a[7:4];
endmodule
