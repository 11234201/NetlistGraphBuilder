/** Symmetric minimum clearance. An unspecified node keeps the provider default,
 * so one compact neighbor cannot reduce an ordinary node's protection.
 */
export function getNodeSeparation(left, right, defaultGap) {
  return Math.max(left.nodeSpacing?.vertical ?? defaultGap, right.nodeSpacing?.vertical ?? defaultGap);
}
