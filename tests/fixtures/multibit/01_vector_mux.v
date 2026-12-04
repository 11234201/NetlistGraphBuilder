// 脱敏样例 01：多 bit MUX（复现 naming-interface-mismatch）
// 预期：两个 OP_MUX 均识别为 2-bit 2:1 MUX，不再降级黑盒。
module top (
    q2, q, sig, b1, b0, a1, a0, cnt, rst_n, clk
);
    output q2;
    output [1:0] q;
    input sig;
    input b1;
    input b0;
    input a1;
    input a0;
    input [1:0] cnt;
    input rst_n;
    input clk;

    wire w7;
    wire w11;
    wire w13;
    wire \q[1] ;
    wire \q[0] ;
    wire [1:0] w10;
    wire [1:0] w12;

    assign q[0] = \q[0] ;
    assign q[1] = \q[1] ;

    OP_ADFFR_PN_GATE q2_reg (.clocked_on(clk), .next_state(w12[0]), .clear(rst_n), .Q(q2));
    OP_ADFFR_PN_GATE \q_reg[1]  (.clocked_on(clk), .next_state(w10[1]), .clear(rst_n), .Q(\q[1] ));
    OP_ADFFR_PN_GATE \q_reg[0]  (.clocked_on(clk), .next_state(w10[0]), .clear(rst_n), .Q(\q[0] ));

    OP_EQ u2 (.A(rst_n), .B(1'b0), .Y(w7));

    // 2-bit 2:1 MUX：A/B/Y 为 2-bit，S 为 1-bit
    OP_MUX u3 (.A({ a1, a0 }), .B({ w12[1], sig }), .S(w11), .Y(w10));

    OP_LT u4 (.A(cnt), .B({ 1'b1, 1'b1 }), .Y(w11));

    OP_MUX u5 (.A({ a1, a0 }), .B({ b1, b0 }), .S(w13), .Y(w12));

    OP_LT u6 (.A(cnt), .B({ 1'b1, 1'b0 }), .Y(w13));
endmodule
