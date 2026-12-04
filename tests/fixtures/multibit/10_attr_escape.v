// 脱敏样例 10：内联属性 + 转义标识符 + 升序范围
// 预期：属性被跳过；转义名保留；[0:7] 升序范围正确识别。
module top (
    a, b, y
);
    input  [0:7] a;
    input  [7:0] b;
    output [7:0] y;

    wire [7:0] \w[0] ;

    assign \w[0] [7:0] = a[0:7] * (*multiplicand="rhs"*) b[7:0];
    assign y[7:0] = \w[0] [7:0];
endmodule
