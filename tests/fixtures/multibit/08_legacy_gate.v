// 脱敏样例 08：门级回归样例（vectorMode=false 必须与现状一致）
// 预期：逻辑门符号、bit 级连接、无算子节点。
module top (
    a, b, y
);
    input  a;
    input  b;
    output y;

    wire n1;
    wire n2;

    OP_AND u1 (.A(a), .B(b), .Y(n1));
    OP_OR  u2 (.A(n1), .B(b), .Y(n2));
    OP_INV u3 (.A(n2), .Y(y));
endmodule
