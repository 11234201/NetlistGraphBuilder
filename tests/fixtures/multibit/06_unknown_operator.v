// 脱敏样例 06：未知算子 + 位宽冲突
// 预期：OP_XYZ 降级为黑盒边界并保留连接；OP_ADD 位宽冲突给 vector-interface-mismatch。
module top (
    a, b, y_unknown, y_mismatch
);
    input  [7:0] a;
    input  [7:0] b;
    output [7:0] y_unknown;
    output [7:0] y_mismatch;

    OP_XYZ u_unknown (.A(a[7:0]), .B(b[7:0]), .Y(y_unknown[7:0]));

    // A=8bit、B=4bit，宽度不一致，触发位宽冲突诊断
    OP_ADD u_mismatch (.A(a[7:0]), .B(b[3:0]), .Y(y_mismatch[7:0]));
endmodule
