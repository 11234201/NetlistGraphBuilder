// Independent components expose unintended whole-graph translations.
module signed_components(input a, input b, output y, output z);
  wire left_net, right_net;
  BUF_X1 left_driver (.A(a), .Z(left_net));
  BUF_X1 left_sink (.A(left_net), .Z(y));
  BUF_X1 right_driver (.A(b), .Z(right_net));
  BUF_X1 right_sink (.A(right_net), .Z(z));
endmodule

// Wide labels and vector consumers exercise presentation bounds and Join placement.
module signed_bus(input [7:0] source, output [3:0] WESTERN_WIDE_WIRE_LABEL,
                  output [3:0] EASTERN_WIDE_WIRE_LABEL);
  assign WESTERN_WIDE_WIRE_LABEL = source[7:4];
  assign EASTERN_WIDE_WIRE_LABEL = source[3:0];
endmodule

module signed_hierarchy(input a, output y);
  signed_leaf branch (.a(a), .y(y));
endmodule

module signed_leaf(input a, output y);
  BUF_X1 gate_in_leaf (.A(a), .Z(y));
endmodule
