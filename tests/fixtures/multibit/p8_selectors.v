module p8_selectors(
    input [7:0] a, b, c, d,
    input [3:0] sel,
    input s0, s1,
    output [7:0] one_hot, priority_value
);
    DEMO_VECTOR_SELECTOR vector_select(.D0(a), .D1(b), .D2(c), .D3(d), .SEL(sel), .Y(one_hot));
    DEMO_PIN_SELECTOR pin_select(.D0(a), .D1(b), .S0(s0), .S1(s1), .Y(priority_value));
endmodule
