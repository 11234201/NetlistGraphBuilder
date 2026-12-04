// 脱敏样例 09：超大位宽（上限保护）
// 预期：不逐 bit 展开，保留总线节点，产生 vector-width-limit 诊断，不卡死。
module top (
    a, y
);
    input  [65535:0] a;
    output [65535:0] y;

    assign y[65535:0] = a[65535:0];
endmodule
