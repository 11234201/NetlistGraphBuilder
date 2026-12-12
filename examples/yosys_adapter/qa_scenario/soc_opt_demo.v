// Synthetic 3-level hierarchical RTL fixture for Yosys + NGB bidirectional QA.
// Features:
//  - 3-level hierarchy: soc_opt_demo -> core_pipe -> alu_slice (WIDTH=8 / 4 x2)
//  - Dead branch & tautology redundancy for `opt` removal
//  - Common subexpression (a[3:0] + b[3:0]) for `opt` sharing/restructuring
//  - Cross-order bus slicing/concatenation + escaped scalar `\dbg_sig[3:0] `
//  - Blackbox macro with unconnected formal output + sequential `always` with ARST/EN
//  - Optional LANE_COUNT parameter for optimization experiments. This reduction
//    can be simplified; use soc_opt_demo_large.v for the >2,000-node Canvas test.

(* blackbox *)
module sram_macro (
    input  [3:0] addr,
    input        en,
    output [3:0] rdata,
    output       nc_out
);
endmodule

module alu_slice #(
    parameter WIDTH = 8
) (
    input  [WIDTH-1:0] a,
    input  [WIDTH-1:0] b,
    input              sel,
    output [WIDTH-1:0] y,
    output             overflow
);
    wire [WIDTH-1:0] sum_a = a + b;
    wire [WIDTH-1:0] sum_b = a + b; // Duplicate expression (CSE candidate for `opt`)
    wire [WIDTH-1:0] mix   = (a & b) ^ (sel ? sum_a : sum_b);
    wire [WIDTH-1:0] dead  = (a ^ a) | (b & {WIDTH{1'b0}}); // Redundant zero for `opt`

    assign y        = mix ^ dead;
    assign overflow = ^sum_a;
endmodule

module ctrl_unit (
    input        clk,
    input        arst,
    input        en,
    input  [3:0] mode,
    output reg   alu_sel,
    output reg [3:0] mask_out
);
    reg [3:0] dead_reg;

    always @(posedge clk or posedge arst) begin
        if (arst) begin
            alu_sel  <= 1'b0;
            mask_out <= 4'b0000;
            dead_reg <= 4'b0000;
        end else if (en) begin
            alu_sel  <= mode[0] ^ mode[1];
            mask_out <= {mode[1:0], mode[3:2]};
            if (1'b0) begin
                // Intentional unreachable branch eliminated by `opt`
                dead_reg <= mode + 4'b0101;
            end
        end
    end
endmodule

module core_pipe #(
    parameter LANE_COUNT = 1
) (
    input        clk,
    input        arst,
    input        en,
    input        alu_sel,
    input  [7:0] a,
    input  [7:0] b,
    input  [3:0] mask_in,
    output [7:0] swapped,
    output reg [7:0] pipe_q
);
    wire [7:0] lo_y;
    wire [3:0] hi_y;
    wire [3:0] dup_y;
    wire [7:0] reconv_a;
    wire [7:0] reconv_b;
    wire [7:0] lane_acc;

    // 8-bit primary ALU slice
    alu_slice #(.WIDTH(8)) u_alu_lo (
        .a       (a),
        .b       (b),
        .sel     (alu_sel),
        .y       (lo_y),
        .overflow()
    );

    // 4-bit parameterized ALU slice (triggers Yosys $paramod) with constant-padded upper bits
    alu_slice #(.WIDTH(4)) u_alu_hi (
        .a       (a[7:4]),
        .b       ({2'b00, b[1:0]}),
        .sel     (alu_sel),
        .y       (hi_y),
        .overflow()
    );

    // Repeated 4-bit parameterized instance for multi-occurrence disambiguation
    alu_slice #(.WIDTH(4)) u_alu_dup (
        .a       (a[3:0]),
        .b       (mask_in),
        .sel     (alu_sel),
        .y       (dup_y),
        .overflow()
    );

    // Cross-order concatenation for Split/Join tap & Buses/Bits verification
    assign swapped  = {lo_y[3:0], hi_y ^ dup_y};
    // Reconvergent combinational cone (two branches from `swapped` reconverge into `pipe_q`)
    assign reconv_a = swapped ^ {mask_in, 4'b0011};
    assign reconv_b = (swapped & {4'b1111, mask_in}) + 8'h01;

    // Optional replicated reduction (not a guaranteed large-graph workload).
    wire [7:0] lane_xor [0:LANE_COUNT-1];
    genvar g;
    generate
        for (g = 0; g < LANE_COUNT; g = g + 1) begin : gen_lane
            wire [7:0] t0 = (reconv_a + g[7:0]) ^ reconv_b;
            wire [7:0] t1 = (t0 & a) ^ (t0 | b);
            assign lane_xor[g] = (g == 0) ? t1 : (t1 ^ lane_xor[g - 1]);
        end
    endgenerate
    assign lane_acc = lane_xor[LANE_COUNT - 1];

    always @(posedge clk or posedge arst) begin
        if (arst)
            pipe_q <= 8'h00;
        else if (en)
            pipe_q <= lane_acc;
    end
endmodule

module soc_opt_demo #(
    parameter LANE_COUNT = 1
) (
    input        clk,
    input        arst,
    input        en,
    input  [3:0] mode,
    input  [7:0] a,
    input  [7:0] b,
    output [7:0] y,
    output       dbg_out
);
    wire       alu_sel;
    wire [3:0] mask_bus;
    wire [7:0] swapped_bus;
    wire [7:0] core_q;
    wire [3:0] sram_q;
    // Escaped scalar net whose spelling resembles a 4-bit bus
    wire       \dbg_sig[3:0] ;

    ctrl_unit u_ctl (
        .clk     (clk),
        .arst    (arst),
        .en      (en),
        .mode    (mode),
        .alu_sel (alu_sel),
        .mask_out(mask_bus)
    );

    core_pipe #(.LANE_COUNT(LANE_COUNT)) u_core (
        .clk     (clk),
        .arst    (arst),
        .en      (en),
        .alu_sel (alu_sel),
        .a       (a),
        .b       (b),
        .mask_in (mask_bus),
        .swapped (swapped_bus),
        .pipe_q  (core_q)
    );

    sram_macro u_sram (
        .addr  (mask_bus),
        .en    (en),
        .rdata (sram_q),
        .nc_out()
    );

    // Glue logic between submodules (visible as glue-abstracted edge in Hierarchy Overview)
    assign \dbg_sig[3:0] = (swapped_bus[0] ^ sram_q[0]) & en;
    assign y             = core_q ^ {4'b0000, sram_q};
    assign dbg_out       = \dbg_sig[3:0] ;
endmodule
