import { useEffect, useId, useState } from "react";
import { Animated, Easing, StyleSheet, View } from "react-native";
import Svg, { Defs, LinearGradient, Path, Stop } from "react-native-svg";
import { useTheme } from "@/theme/ThemeProvider";
import { Orbit } from "@/components/OciraArt";
import { useMotionPreference } from "@/components/ui";

/** Two layers of hills and a low sun; no raster assets or network dependencies. */
export function Sky({ horizon = true }: { horizon?: boolean }) {
  const { theme } = useTheme();
  const dark = theme.mode === "dark";
  const id = "sky" + useId().replace(/[^a-z0-9]/gi, "");
  const end = horizon ? dark ? "#725995" : "#FFE7C7" : theme.bg;
  return <View pointerEvents="none" style={StyleSheet.absoluteFill} accessibilityElementsHidden>
    <Svg width="100%" height="100%" viewBox="0 0 400 210" preserveAspectRatio="none" accessible={false}>
      <Defs>
        <LinearGradient id={id} x1="0%" y1="0%" x2="12%" y2="100%">
          <Stop offset="0" stopColor={dark ? "#292758" : "#D7DEFF"} />
          <Stop offset=".57" stopColor={dark ? "#3B3775" : "#EAE4FF"} />
          <Stop offset="1" stopColor={end} />
        </LinearGradient>
      </Defs>
      <Path fill={"url(#" + id + ")"} d="M0 0H400V210H0Z" />
      <Path fill="#FFFFFF" opacity={dark ? .65 : .9}
        d="M48 16q0 7 7 7-7 0-7 8 0-8-7-8 7 0 7-7Zm144 77q0 5 6 6-6 0-6 7-1-6-7-7 6-1 7-6Zm38-60q1 9 9 9-8 0-9 9-1-9-9-9 8 0 9-9ZM371 52q1 6 7 7-6 1-7 7-1-6-7-7 6-1 7-7Z" />
      {horizon && <>
        <Path fill={dark ? "#FFEAB4" : "#FFCF67"} d="M376 108a34 34 0 1 1-68 0 34 34 0 1 1 68 0"/>
        <Path fill={dark ? "#FFFFFF" : "#FFFEFC"} opacity={dark ? .26 : .96}
          d="M238 150q0-11 13-12c4-27 42-25 46 0q13-6 20 12Zm101-33q2-9 13-10 11-31 38-11l12-3v24Z"/>
        <Path fill={dark ? "#514590" : "#C5BCFF"}
          d="M0 161Q39 142 99 179T216 164Q249 143 283 158T353 148Q379 133 400 138V212H0Z"/>
        <Path fill={dark ? "#383471" : "#A39BF9"}
          d="M0 175Q62 153 150 187T297 174Q344 151 400 165V212H0Z"/>
        <Path fill={dark ? "#242544" : "#7871EC"}
          d="M0 206Q79 173 170 206Q249 223 318 192T400 187V212H0Z"/>
        <Path fill="none" stroke={dark ? "#9A92EF" : "#FFF"} strokeWidth="1.6" opacity=".78"
          d="M-8 185Q81 167 170 199M243 195Q321 149 417 182"/>
      </>}
    </Svg>
  </View>;
}

export function Flight({ size = 136 }: { size?: number }) {
  const preference = useMotionPreference();
  const [progress] = useState(() => new Animated.Value(1));
  useEffect(() => {
    if (preference !== false) return;
    progress.setValue(0);
    const enter = Animated.timing(progress, { toValue: 1, duration: 810,
      easing: Easing.bezier(.16, .9, .25, 1), useNativeDriver: true });
    enter.start();
    return () => { enter.stop(); progress.setValue(1); };
  }, [preference, progress]);
  const units = size / 160;
  return <Animated.View pointerEvents="none" accessibilityElementsHidden style={{
    width: size, height: size * .85, transform: [
      { translateX: progress.interpolate({ inputRange: [0, 1], outputRange: [-22, 0] }) },
      { translateY: progress.interpolate({ inputRange: [0, .72, 1], outputRange: [22, -4, 0] }) },
      { rotate: progress.interpolate({ inputRange: [0, 1], outputRange: ["14deg", "0deg"] }) }
    ]
  }}>
    <View style={{ position: "absolute", left: 34 * units, top: 12 * units, transform: [{ rotate: "12deg" }] }}>
      <Orbit size={84 * units} />
    </View>
    <Svg width={size} height={size * .85} viewBox="0 0 160 136" accessible={false}>
      <Path d="M32 97 4 104m42 4-23 9m27 3-7 4" stroke="#6561DA" strokeLinecap="round" strokeWidth={3}/>
      <Path fill="#FFFDF4" stroke="#202140" strokeWidth={3.4} strokeLinejoin="round" d="M16 73 153 43 79 129 63 99Z"/>
      <Path fill="#FF815A" stroke="#202140" strokeWidth={3.4} strokeLinejoin="round" d="m63 99 90-56-72 61-15 20Z"/>
      <Path fill="#FFCC5E" stroke="#202140" strokeWidth={3.4} strokeLinejoin="round" d="m153 43-74 61 36 14Z"/>
      <Path fill="#FFCF60" stroke="#202140" strokeWidth={2.5} strokeLinejoin="round"
        d="M22 34q1 12 13 13-12 1-13 13-1-12-13-13 12-1 13-13Zm108-26q1 9 10 10-9 1-10 10-1-9-10-10 9-1 10-10Z"/>
    </Svg>
  </Animated.View>;
}
