import { useEffect, useState } from "react";
import { Animated, Easing, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { Orbit } from "@/components/OciraArt";
import { useMotionPreference } from "@/components/ui";
import { useTheme } from "@/theme/ThemeProvider";

export function Flight({ size }: { size: number }) {
  const { theme } = useTheme();
  const preference = useMotionPreference();
  const [progress] = useState(() => new Animated.Value(1));
  useEffect(() => {
    if (preference !== false) return;
    progress.setValue(0);
    const enter = Animated.timing(progress, { toValue: 1, duration: 620,
      easing: Easing.bezier(.16, .9, .25, 1), useNativeDriver: true });
    enter.start();
    return () => { enter.stop(); progress.setValue(1); };
  }, [preference, progress]);
  const units = size / 160;
  return <Animated.View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{
    width: size, height: size * .85, transform: [
      { translateX: progress.interpolate({ inputRange: [0, 1], outputRange: [-12, 0] }) },
      { translateY: progress.interpolate({ inputRange: [0, .72, 1], outputRange: [14, -3, 0] }) },
      { rotate: progress.interpolate({ inputRange: [0, 1], outputRange: ["8deg", "0deg"] }) }
    ]
  }}>
    <View style={{ position: "absolute", left: 34 * units, top: 12 * units, transform: [{ rotate: "12deg" }] }}>
      <Orbit size={84 * units} />
    </View>
    <Svg width={size} height={size * .85} viewBox="0 0 160 136" accessible={false}>
      <Path d="M32 97 4 104m42 4-23 9m27 3-7 4" stroke={theme.mode === "dark" ? "#BBB9FF" : "#6963F6"} strokeLinecap="round" strokeWidth={3}/>
      <Path fill="#FFFDF4" stroke="#202140" strokeWidth={3.4} strokeLinejoin="round" d="M16 73 153 43 79 129 63 99Z"/>
      <Path fill="#FF815A" stroke="#202140" strokeWidth={3.4} strokeLinejoin="round" d="m63 99 90-56-72 61-15 20Z"/>
      <Path fill="#FFCC5E" stroke="#202140" strokeWidth={3.4} strokeLinejoin="round" d="m153 43-74 61 36 14Z"/>
      <Path fill="#FFCF60" stroke="#202140" strokeWidth={2.5} strokeLinejoin="round"
        d="M22 34q1 12 13 13-12 1-13 13-1-12-13-13 12-1 13-13Zm108-26q1 9 10 10-9 1-10 10-1-9-10-10 9-1 10-10Z"/>
    </Svg>
  </Animated.View>;
}
