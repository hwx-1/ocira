/**
 * 登录页的流动背景：三个低饱和色块缓慢漂移，卡片叠在它上面形成玻璃感。
 * 开启系统「减弱动态效果」后色块保持静止。
 */
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Animated, Easing, StyleSheet, View } from "react-native";
import Svg, { Circle, Defs, RadialGradient, Stop } from "react-native-svg";

interface BlobSpec {
  size: number;
  left?: number;
  right?: number;
  top?: number;
  bottom?: number;
  color: string;
  dx: number;
  dy: number;
  scale: number;
  duration: number;
}

const BLOBS: BlobSpec[] = [
  { size: 300, left: -90, top: -40, color: "#9ec5ff", dx: 60, dy: 50, scale: 1.12, duration: 18000 },
  { size: 280, right: -100, top: 180, color: "#c9b8ff", dx: -50, dy: 70, scale: 1.08, duration: 22000 },
  { size: 320, left: 20, bottom: -120, color: "#a8e6cf", dx: 40, dy: -60, scale: 1.15, duration: 20000 }
];

function Blob({ spec, id, animate }: { spec: BlobSpec; id: string; animate: boolean }) {
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!animate) return;
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(progress, {
          toValue: 1,
          duration: spec.duration,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true
        }),
        Animated.timing(progress, {
          toValue: 0,
          duration: spec.duration,
          easing: Easing.inOut(Easing.sin),
          useNativeDriver: true
        })
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [animate, progress, spec.duration]);

  const radius = spec.size / 2;

  return (
    <Animated.View
      pointerEvents="none"
      style={[
        styles.blob,
        {
          width: spec.size,
          height: spec.size,
          left: spec.left,
          right: spec.right,
          top: spec.top,
          bottom: spec.bottom,
          transform: [
            { translateX: progress.interpolate({ inputRange: [0, 1], outputRange: [0, spec.dx] }) },
            { translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [0, spec.dy] }) },
            { scale: progress.interpolate({ inputRange: [0, 1], outputRange: [1, spec.scale] }) }
          ]
        }
      ]}
    >
      <Svg width={spec.size} height={spec.size}>
        <Defs>
          <RadialGradient id={id} cx="50%" cy="50%" r="50%">
            <Stop offset="0" stopColor={spec.color} stopOpacity={0.9} />
            <Stop offset="1" stopColor={spec.color} stopOpacity={0} />
          </RadialGradient>
        </Defs>
        <Circle cx={radius} cy={radius} r={radius} fill={`url(#${id})`} />
      </Svg>
    </Animated.View>
  );
}

export function GlassBackdrop() {
  const [reduceMotion, setReduceMotion] = useState(false);

  useEffect(() => {
    let alive = true;
    void AccessibilityInfo.isReduceMotionEnabled().then((enabled) => {
      if (alive) setReduceMotion(enabled);
    });
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", (enabled) => {
      setReduceMotion(enabled);
    });
    return () => {
      alive = false;
      subscription.remove();
    };
  }, []);

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="none">
      {BLOBS.map((spec, index) => (
        <Blob key={spec.color} spec={spec} id={`login-blob-${index}`} animate={!reduceMotion} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  blob: {
    position: "absolute"
  }
});
