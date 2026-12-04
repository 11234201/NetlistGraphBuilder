// 脱敏样例 03：移位 + 比较 + 逻辑
// 预期：shl/shr/lt/ge/eq/and/or/xor 生成算子节点；比较结果 1-bit。
module top (
    a, b, sh, y_shl, y_shr, y_lt, y_ge, y_eq, y_logic
);
    input  [15:0] a;
    input  [15:0] b;
    input  [3:0]  sh;
    output [15:0] y_shl;
    output [15:0] y_shr;
    output        y_lt;
    output        y_ge;
    output        y_eq;
    output [15:0] y_logic;

    assign y_shl[15:0] = a[15:0] << sh[3:0];
    assign y_shr[15:0] = a[15:0] >> sh[3:0];
    assign y_lt        = a[15:0] <  b[15:0];
    assign y_ge        = a[15:0] >= b[15:0];
    assign y_eq        = a[15:0] == b[15:0];
    assign y_logic[15:0] = (a[15:0] & b[15:0]) | (a[15:0] ^ b[15:0]);
endmodule
