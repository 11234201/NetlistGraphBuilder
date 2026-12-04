// 脱敏样例 02：中缀算术表达式 + 三元
// 预期：add/sub/mul/ternary 均生成算子节点，位宽按规则表推断。
module top (
    I1, I2, s, O1, O2, O3
);
    input  [33:0] I1;
    input  [33:0] I2;
    input         s;
    output [34:0] O1;
    output [34:0] O2;
    output [67:0] O3;

    wire [34:0] w_add;
    wire [34:0] w_sub;
    wire [67:0] w_mul;
    wire [34:0] w_mux;

    assign w_add[34:0] = $signed(I1[33:0]) + $signed(I2[33:0]);
    assign w_sub[34:0] = $signed(I1[33:0]) - $signed(I2[33:0]);
    assign w_mul[67:0] = I1[33:0] * I2[33:0];
    assign w_mux[34:0] = s ? w_add[34:0] : w_sub[34:0];

    assign O1[34:0] = w_add[34:0];
    assign O2[34:0] = w_mux[34:0];
    assign O3[67:0] = w_mul[67:0];
endmodule
