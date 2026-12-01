// Independently composed escaped-name and Compare examples (2026-12-01).
// A slash inside an escaped identifier is part of that identifier.
module \logic/small (input \bus/input[0] , output \bus/result[0] );
  wire intermediate;
  INV_X1 \stage/invert (.A(\bus/input[0] ), .ZN(intermediate));
  INV_X1 \stage/restore (.A(intermediate), .ZN(\bus/result[0] ));
endmodule

module \logic/branch (input \bus/input[0] , output tap_first, output tap_second, output \bus/result[0] );
  wire intermediate;
  BUF_X1 \stage/prepare (.A(\bus/input[0] ), .Z(intermediate));
  BUF_X1 \stage/first (.A(intermediate), .Z(tap_first));
  BUF_X1 \stage/second (.A(tap_first), .Z(tap_second));
  BUF_X1 \stage/result (.A(tap_second), .Z(\bus/result[0] ));
endmodule

module \logic/small_Flex (input \bus/input[0] , output \bus/result[0] );
  BUF_X1 \stage/pass (.A(\bus/input[0] ), .Z(\bus/result[0] ));
endmodule

module \logic/branch_Flex (input \bus/input[0] , output tap_first, output tap_second, output \bus/result[0] );
  BUF_X1 \stage/first (.A(\bus/input[0] ), .Z(tap_first));
  BUF_X1 \stage/second (.A(tap_first), .Z(tap_second));
  BUF_X1 \stage/result (.A(tap_second), .Z(\bus/result[0] ));
endmodule
