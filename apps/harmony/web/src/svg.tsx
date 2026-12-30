import type { SVGProps } from "react";

// Use native SVG nodes for the same vector logo, brush paths and gradients.
// Animated.createAnimatedComponent passes its ref through to the path.
export default function Svg({ accessible, ...props }: SVGProps<SVGSVGElement> & { accessible?: boolean }) {
  return <svg {...props} aria-hidden={accessible === false} />;
}
export function Path({ style, collapsable, ...props }: SVGProps<SVGPathElement> & { collapsable?: boolean }) {
  // RN Animated supplies a style array. Path styling here uses SVG attributes.
  return <path {...props} style={Array.isArray(style) ? Object.assign({}, ...style) : style} />;
}
export const Circle = "circle";
export const Defs = "defs";
export const Ellipse = "ellipse";
export const LinearGradient = "linearGradient";
export const Stop = "stop";
