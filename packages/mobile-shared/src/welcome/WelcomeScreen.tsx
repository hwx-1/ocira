import { Animated, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Defs, LinearGradient, Path, Stop } from "react-native-svg";
import { BRUSH_DARK, BRUSH_LIGHT, WELCOME_COPY, WELCOME_LETTERING } from "./welcome-lettering";
import { WELCOME_END, WELCOME_HOLD_UNTIL, WELCOME_STEPS } from "./welcome-transition";
import { useTheme } from "../theme/ThemeProvider";

const AnimatedPath = Animated.createAnimatedComponent(Path);
const COLOR_BOUNDS = [[15, 308], [125, 195], [51, 270]] as const;

export function WelcomeScreen({ time, reduced, onReady }: {
  time: Animated.Value;
  reduced: boolean;
  onReady: () => void;
}) {
  const { theme } = useTheme();
  const { width: viewportWidth, height: viewportHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const width = Math.max(1, Math.min(460, viewportWidth - 52 - insets.left - insets.right, viewportHeight - 52));
  const colors = theme.monochrome ? [theme.text, theme.textSecondary] : theme.mode === "dark" ? BRUSH_DARK : BRUSH_LIGHT;

  const offset = (length: number, start: number, duration: number) => time.interpolate({
    inputRange: [start, start + duration],
    outputRange: [length, 0],
    extrapolate: "clamp"
  });
  // Keep the overlay opaque; only the lettering fades, so the outgoing login never flashes.
  const opacity = time.interpolate({
    inputRange: [0, WELCOME_HOLD_UNTIL, WELCOME_END],
    outputRange: [1, 1, 0],
    extrapolate: "clamp"
  });

  return (
    <Animated.View
      accessible
      accessibilityRole="header"
      accessibilityLabel={WELCOME_COPY}
      onLayout={({ nativeEvent: { layout } }) => {
        if (layout.width > 0 && layout.height > 0) onReady();
      }}
      style={{ width, opacity: reduced ? 1 : opacity }}
    >
      {WELCOME_LETTERING.map((line, index) => {
        const step = WELCOME_STEPS[index];
        const id = `ocira-welcome-${index}`;
        const brush = {
          fill: "none",
          stroke: `url(#${id})`,
          strokeLinecap: "round" as const,
          strokeLinejoin: "round" as const,
          strokeWidth: line.width
        };
        return (
          <Svg key={line.word} width={width} height={width * 83 / 320} viewBox={line.viewBox} accessible={false}>
            <Defs>
              <LinearGradient id={id} x1={COLOR_BOUNDS[index][0]} y1="16" x2={COLOR_BOUNDS[index][1]} y2="62" gradientUnits="userSpaceOnUse">
                {colors.map((color, stop) => (
                  <Stop key={color} offset={stop / (colors.length - 1)} stopColor={color} />
                ))}
              </LinearGradient>
            </Defs>
            {reduced ? <Path d={line.path} {...brush} /> : (
              <AnimatedPath d={line.path} {...brush}
                strokeDasharray={[line.pathLength, line.pathLength]}
                strokeDashoffset={offset(line.pathLength, step.start, step.draw)} />
            )}
            {line.marks && line.marksLength ? reduced ? (
              <Path d={line.marks} {...brush} />
            ) : (
              <AnimatedPath d={line.marks} {...brush}
                strokeDasharray={[line.marksLength, line.marksLength]}
                strokeDashoffset={offset(line.marksLength, step.start + step.draw, step.marks)} />
            ) : null}
          </Svg>
        );
      })}
    </Animated.View>
  );
}
