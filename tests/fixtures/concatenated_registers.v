// Independently composed structural fixture (2026-12-01).
// Synthetic cell names exercise generic naming, not a vendor/engineering library.
// Four scalar registers feed ordered, rotated and nested vector concatenations.
module concatenated_registers(input [3:0] data, input clk, input reset,
    output equal, output empty);
  wire \state[0] , \state[1] , \state[2] , \state[3] ;
  ALPHA_ADFFR_PN_CELL \capture[0] (.clocked_on(clk), .next_state(data[0]), .clear(reset), .Q(\state[0] ));
  ALPHA_ADFFR_PN_CELL \capture[1] (.clocked_on(clk), .next_state(data[1]), .clear(reset), .Q(\state[1] ));
  ALPHA_ADFFR_PN_CELL \capture[2] (.clocked_on(clk), .next_state(data[2]), .clear(reset), .Q(\state[2] ));
  ALPHA_ADFFR_PN_CELL \capture[3] (.clocked_on(clk), .next_state(data[3]), .clear(reset), .Q(\state[3] ));
  ALPHA_EQ_CELL compare (.A({\state[3] , \state[2] , \state[1] , \state[0] }),
    .B({\state[0] , {\state[3] , \state[2] }, \state[1] }), .Y(equal));
  BETA_LOGIC_NOT_CELL reduce (.A({\state[3] , \state[2] , \state[1] , \state[0] }), .Y(empty));
endmodule
