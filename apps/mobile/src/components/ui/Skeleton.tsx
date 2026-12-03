import { useEffect } from "react";
import { type StyleProp, type ViewStyle } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";

import { cn } from "../../lib/cn";

const SKELETON_MIN_OPACITY = 0.45;
const SKELETON_STATIC_OPACITY = 0.7;
const SKELETON_MAX_OPACITY = 0.9;
const SKELETON_PULSE_MS = 900;

/** A pulsing placeholder for content that is still loading; shape it with size class names. */
export function Skeleton(props: {
  readonly className?: string;
  readonly style?: StyleProp<ViewStyle>;
}) {
  const reducedMotion = useReducedMotion();
  const opacity = useSharedValue(SKELETON_MIN_OPACITY);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the pulse is a shared-value animation, not React state
  useEffect(() => {
    if (reducedMotion) {
      opacity.set(SKELETON_STATIC_OPACITY);
      return;
    }
    opacity.set(SKELETON_MIN_OPACITY);
    opacity.set(
      withRepeat(
        withTiming(SKELETON_MAX_OPACITY, {
          duration: SKELETON_PULSE_MS,
          easing: Easing.inOut(Easing.quad),
        }),
        -1,
        true,
      ),
    );
    return () => cancelAnimation(opacity);
  }, [opacity, reducedMotion]);
  const pulseStyle = useAnimatedStyle(() => ({ opacity: opacity.get() }));
  return (
    <Animated.View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      className={cn("rounded-md bg-foreground/10", props.className)}
      style={[pulseStyle, props.style]}
    />
  );
}
