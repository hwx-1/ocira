import { useEffect, useState } from "react";
import { Animated, Easing, StyleSheet, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { useTheme } from "../theme/ThemeProvider";
import { useMotionPreference } from "./ui";

const ink = "#111111";
const iris = "#52525B";
const coral = "#FF704D";
const pen = { stroke: ink, strokeWidth: 3, strokeLinecap: "round", strokeLinejoin: "round" } as const;

export function Wordmark({ width = 94 }: { width?: number }) {
  const { theme } = useTheme();
  return <View accessible accessibilityLabel="Ocira" accessibilityRole="header">
    <Svg width={width} height={width * 44 / 134} viewBox="0 0 134 44" accessible={false}>
      <Path fill="none" stroke={theme.text} strokeWidth={6.2} strokeLinecap="round" strokeLinejoin="round"
        d="M28 25C28 6 4 7 4 25c0 18 24 19 24 0ZM56 16C47 6 36 13 36 25c0 12 12 18 20 9M68 13v25M81 13v25m0-11q3-17 15-14M129 13v25m0-13c0-18-24-18-24 0s24 18 24 0" />
      <Path fill={coral} d="M64 4a4 4 0 1 0 8 0 4 4 0 1 0-8 0" />
      <Path fill="none" stroke={theme.text} strokeWidth={2.2} strokeLinecap="round" d="M12 24v.6m8-.6v.6m-6.8 3q3 4 5.8 0" />
    </Svg>
  </View>;
}

/** Smiling O with the dot of the i. Also used for the native launcher artwork. */
export function Orbit({ size = 64 }: { size?: number }) {
  return <Svg width={size} height={size} viewBox="0 0 100 100" accessible={false}>
    <Path fill={ink} d="M83 31C100 65 75 97 41 95 17 94 3 75 6 50 10 17 51 1 73 19Z" />
    <Path {...pen} fill={iris} d="M82 26C100 60 72 93 39 90 15 89 2 70 6 46 12 15 52-3 74 16Z" />
    <Path {...pen} fill="#FFFDF6" d="M71 34C84 56 63 80 41 76 22 74 17 53 27 38 37 20 61 17 71 34Z" />
    <Path fill="none" stroke={ink} strokeLinecap="round" strokeWidth={5} d="m37 48 .4 4m19-9 .5 4M41 60q12 8 19-5" />
    <Path {...pen} fill={coral} d="M93 16a11 11 0 1 1-22 0 11 11 0 1 1 22 0" />
  </Svg>;
}

/** The account illustration frames Orbit between the two halves of a planet ring. */
export function ProfileOrbit({ width }: { width: number }) {
  const { theme } = useTheme();
  const dark = theme.mode === "dark";
  const height = width * 150 / 180;
  const stage = { width, height, viewBox: "0 0 180 150", accessible: false };
  return <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
    style={{ width, height }}>
    <Svg {...stage}>
      <Path stroke={dark ? "#A1A1AA" : "#71717A"} fill="none" strokeWidth={1.4}
        d="M12 133C12 86 80 13 119 8M34 139C40 99 115 22 172 18" />
      <Path fill="none" stroke="#D4D4D8" strokeWidth={1.6} strokeDasharray={[3, 6]} strokeLinecap="round"
        d="M5 64Q26 67 48 43T83 6M129 140q21-30 43-41" />
      <Path fill="#FFF" d="M26 27q1 8 9 9-8 1-9 10-1-9-9-10 8-1 9-9ZM147 93q1 8 9 9-8 1-9 9-1-8-9-9 8-1 9-9ZM67 18a2 2 0 1 0 4 0 2 2 0 1 0-4 0M15 130a2 2 0 1 0 4 0 2 2 0 1 0-4 0M164 70a2 2 0 1 0 4 0 2 2 0 1 0-4 0" />
      <Path {...pen} strokeWidth={2.4} fill={theme.sun} d={dark
        ? "M151 13a15 15 0 1 0 10 23q-20 2-10-23Z"
        : "M148 10q1 14 14 16-13 1-16 15-1-13-14-16 14-1 16-15Z"} />
      <Path {...pen} strokeWidth={2.2} fill={coral} d="M53 134a5 5 0 1 0 10 0 5 5 0 1 0-10 0" />
      <Path {...pen} strokeWidth={2.5} fill="#FFB339"
        d="M13 115C4 90 149 37 158 62L149 65C135 57 36 92 22 115Z" />
    </Svg>
    <View style={{ position: "absolute", top: height * .14, left: width * .196 }}>
      <Orbit size={width * .58} />
    </View>
    <View style={StyleSheet.absoluteFill}>
      <Svg {...stage}>
        <Path {...pen} strokeWidth={2.5} fill={theme.sun}
          d="M13 115C23 143 169 87 158 62L149 65C149 80 41 121 22 115Z" />
        <Path fill="#FFF" stroke={ink} strokeWidth={2.1} strokeLinejoin="round"
          d="M114 101q1 12 13 14-12 1-14 13-1-11-13-14 12 0 14-13Z" />
      </Svg>
    </View>
  </View>;
}

// Fixed design space. The three animated layers use only opacity and transforms,
// so drawing a frame never requires rewriting paths or reflowing the form.
export function DeskScene({ width, animate = false }: { width: number; animate?: boolean }) {
  const { theme } = useTheme();
  const dark = theme.mode === "dark";
  const line = dark ? "#FAFAFA" : ink;
  const preference = useMotionPreference();
  const [time] = useState(() => new Animated.Value(0));
  const moving = animate && preference === false;
  useEffect(() => {
    if (!moving) return;
    const flight = Animated.timing(time, {
      toValue: 1, duration: 1350, easing: Easing.linear, useNativeDriver: true
    });
    flight.start();
    return () => flight.stop();
  }, [moving, time]);
  const tween = (inputRange: number[], outputRange: number[]) => time.interpolate({
    inputRange, outputRange, extrapolate: "clamp"
  });
  const unit = width / 340;
  const stage = { width, height: 234 * unit, viewBox: "0 0 340 234", accessible: false };
  return <View pointerEvents="none" style={{ width, height: stage.height }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
    <Svg {...stage}>
      <Path fill={dark ? "#27272A" : "#F4F4F5"} d="M42 156C11 79 78 35 137 49 217 68 201 14 263 41 317 65 324 123 282 171 249 209 64 218 42 156Z" />
      <Path fill={dark ? "#3F3F46" : "#E4E4E7"} d="M24 203c2-16 280-20 287-3 6 15-277 22-287 3Z" />
      <Path fill="none" stroke={dark ? "#A1A1AA" : "#71717A"} strokeDasharray={[4, 6]} strokeWidth={2} strokeLinecap="round"
        d="M36 153C-6 125 1 80 36 91c32 10-11 36-9-2C31 30 186-7 227 52c27 38-37 43-20 8 8-16 27-21 49-24" />
      <Path {...pen} fill={theme.sun} d="M68 33q1 14 14 18-15 1-20 16 0-15-14-19 15-1 20-15Z" />
      <Path {...pen} strokeWidth={2} fill={coral} d="M297 104q2 10 12 12-10 2-12 13-3-11-13-12 10-3 13-13Z" />
      <Path fill="none" stroke={line} strokeLinecap="round" strokeWidth={3} d="m86 29 6 7m4-17 2 9m178 120 9-6m-5 16 11 1M27 186h17m248 4h21" />
      <Path fill={coral} d="M242 86a4 4 0 1 1 8 0 4 4 0 1 1-8 0M21 166a3 3 0 1 1 6 0 3 3 0 1 1-6 0" />
    </Svg>
    <Animated.View style={[StyleSheet.absoluteFill, moving && {
      transform: [
        { translateY: tween([0, .3, .48, .62, 1], [20, -9, 3, -2, 0].map(v => v * unit)) },
        { rotate: time.interpolate({ inputRange: [0, .35, .6, 1], outputRange: ["-9deg", "4deg", "-2deg", "0deg"] }) }
      ]
    }]}>
      <View style={{ position: "absolute", top: 31 * unit, left: 102 * unit }}>
        <Orbit size={132 * unit} />
      </View>
      <Svg {...stage}>
        <Path {...pen} fill="none" strokeWidth={6} d="M121 112q-28 4-39 35M212 112q33 31 47-5" />
        <Path {...pen} fill={theme.sun} d="M243 113c-6-5-9-18-3-19 5-1 5 8 9 6l5-16c3-8 11-6 9 3l-2 8 8-11c5-6 12 0 7 7l-7 10c9-6 14 2 6 10l-12 10q-13 6-20-8Z" />
        <Path {...pen} fill="none" strokeWidth={2.4} d="M249 100q13-3 9 9m11-8-4 6" />
      </Svg>
    </Animated.View>
    <View style={StyleSheet.absoluteFill}>
      <Svg {...stage}>
        <Path {...pen} fill="#D4D4D8" d="M61 190h187q10 0 5 7-5 8-15 8H73q-13 0-12-15Z" />
        <Path {...pen} fill="#A1A1AA" d="M56 119h125q7 0 10 9l17 67H77Z" />
        <Path {...pen} fill="#E4E4E7" d="M52 119h122q8 0 10 9l17 67H64l-19-66q-3-10 7-10Z" />
        <Path stroke="#FFF" strokeWidth={3} strokeLinecap="round" fill="none" d="m54 134-1-5q-1-3 3-3h107" />
        <Path {...pen} strokeWidth={2.4} fill="#FFFAEF" d="M118 142q5 12 17 14-12 3-13 14-5-10-17-13 11-2 13-15Z" />
        <Path {...pen} fill={coral} d="M226 166q0-4 5-4h35q5 0 4 5l-3 28q-1 9-11 9h-17q-10 0-10-9Zm44 4q17-4 15 8-1 10-17 11" />
        <Path stroke={ink} strokeWidth={3} fill="none" strokeLinecap="round" d="M239 179v2m15-2v2m-11 6q4 5 8 0" />
        <Path stroke={line} strokeWidth={2.5} fill="none" strokeLinecap="round" d="M244 153q-6-6 1-13m11 14q-5-6 1-12" />
      </Svg>
    </View>
    <Animated.View style={[StyleSheet.absoluteFill, moving && {
      opacity: tween([0, .14, .27], [0, 0, 1]),
      transform: [
        { translateX: tween([0, .2, .55, .82, 1], [-214, -180, -67, 3, 0].map(v => v * unit)) },
        { translateY: tween([0, .2, .48, .78, 1], [51, 8, -19, 3, 0].map(v => v * unit)) },
        { rotate: time.interpolate({ inputRange: [0, .35, .74, 1], outputRange: ["-5deg", "8deg", "1deg", "0deg"] }) }
      ]
    }]}>
      <Svg {...stage}>
        <Path {...pen} fill={theme.sun} d="M245 39 308 12l-19 59-16-17-10 9-1-17Z" />
        <Path {...pen} fill="#FFF5D6" d="m245 39 63-27-46 34Z" />
        <Path {...pen} fill="#FF9561" d="m263 63-1-17 46-34-38 39 3 3Z" />
      </Svg>
    </Animated.View>
  </View>;
}

/** Pairing and team illustrations share the same pen, but show different actions. */
export function ConnectionArt({ team = false, width = 212 }: { team?: boolean; width?: number }) {
  const { theme } = useTheme();
  return <Svg width={width} height={width * 146 / 224} viewBox="0 0 224 146" accessible={false}>
    <Path fill={theme.accentSoft} d="M21 90C8 45 71 4 105 27c39 26 63-26 94 13 26 33 7 80-52 86C89 134 32 129 21 90Z" />
    <Path fill={theme.bgActive} d="M18 124c0-12 191-12 191 0s-191 12-191 0Z" />
    <Path {...pen} fill={theme.sun} d="M93 8q2 12 12 15-11 1-13 11-2-9-12-12 11-3 13-14Z" />
    {team ? <>
      <Path {...pen} fill={coral} d="M130 14h46q26 0 26 24v9q0 18-13 22l3 13-23-10h-39q-21 0-21-24V38q0-24 21-24Z" />
      <Path {...pen} strokeWidth={5} fill="none" d="M145 35v4m22-4v4m-18 11q7 7 14 0" />
      <Path {...pen} fill={iris} d="M47 43h51q26 0 26 28v13q0 24-26 24H59l-24 12 3-15q-17-5-17-24V68q0-25 26-25Z" />
      <Path {...pen} fill="#FFFDF6" d="M48 57h45q17 0 17 18T93 93H48q-14 0-14-18t14-18Z" />
      <Path {...pen} strokeWidth={5} fill="none" d="M60 71v4m23-4v4m-17 6q6 6 12 0" />
      <Path {...pen} fill={theme.sun} d="M133 111a24 24 0 1 1 43-2l4 12-13-3q-20 9-34-7Z" />
      <Path {...pen} fill="none" strokeWidth={5} d="M145 98h.2m9 0h.2m9 0h.2" />
    </> : <>
      <Path {...pen} fill={iris} d="M28 110V55q0-12 12-12h93q12 0 12 12v55Z" />
      <Path {...pen} fill="#FFFDF6" d="M38 101V57q0-4 4-4h89q4 0 4 4v44Z" />
      <Path {...pen} fill="#D4D4D8" d="M17 110h139q-2 13-16 13H33q-15 0-16-13Z" />
      <Path fill={ink} d="M68 60h15v15H68Zm22 0h15v15H90ZM68 81h15v14H68Zm22 0h6v6h-6Zm9 0h6v14h-6ZM87 90h9v5h-9Z" />
      <Path {...pen} fill={coral} d="M152 52h29q10 0 10 10v56q0 10-10 10h-29q-10 0-10-10V62q0-10 10-10Z" />
      <Path {...pen} fill="#FFFDF6" d="M148 63h37v52h-37Z" />
      <Path {...pen} strokeWidth={4} fill="none" d="m157 89 6 6 12-13m-12 39h7" />
      <Path {...pen} stroke={theme.accent} fill="none" strokeWidth={4} d="M149 30q17-16 34 0m-27 8q10-10 20 0m-11 6h2" />
    </>}
  </Svg>;
}
