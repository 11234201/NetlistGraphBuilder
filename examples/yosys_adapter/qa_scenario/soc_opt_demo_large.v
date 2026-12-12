// Dedicated full-graph Canvas fixture. Each lane has independent inputs and
// an observable registered output; no XOR reduction can cancel whole lanes.
// Read this file on its own (it supplies the soc_opt_demo root for qa_init).
module lane_control(input en, input [3:0] mode, output active);
    assign active = en ^ (&mode);
endmodule

module core_pipe_large #(parameter LANE_COUNT = 8) (
    input clk, arst, en,
    input [8*LANE_COUNT-1:0] a, b,
    output reg [16*LANE_COUNT-1:0] pipe_q
);
    wire [16*LANE_COUNT-1:0] next_q;
    genvar lane;
    generate
        for (lane = 0; lane < LANE_COUNT; lane = lane + 1) begin : gen_lane
            wire [7:0] lane_a = a[8*lane +: 8];
            wire [7:0] lane_b = b[8*lane +: 8];
            wire [15:0] product = lane_a * lane_b;
            assign next_q[16*lane +: 16] = product + {lane_b, lane_a};
        end
    endgenerate
    always @(posedge clk or posedge arst) begin
        if (arst) pipe_q <= 0;
        else if (en) pipe_q <= next_q;
    end
endmodule

module soc_opt_demo #(parameter LANE_COUNT = 8) (
    input clk, arst, en,
    input [3:0] mode,
    input [8*LANE_COUNT-1:0] a, b,
    output [16*LANE_COUNT-1:0] y
);
    wire active;
    lane_control u_ctl(.en(en), .mode(mode), .active(active));
    core_pipe_large #(.LANE_COUNT(LANE_COUNT)) u_core(
        .clk(clk), .arst(arst), .en(active), .a(a), .b(b), .pipe_q(y));
endmodule
