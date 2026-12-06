export const MOBILE_SHAPE = {
  group: { ios: 24, android: 16 },
  toast: 26,
  glass: 32,
} as const;

/**
 * Material 3 shape and size steps for Android-drawn chrome. Class spacing runs on the app's 14dp
 * rem, which never lands on Material's 4dp grid, so Android components take these instead.
 */
export const ANDROID_SHAPE = {
  small: 8,
  medium: 12,
  large: 16,
  extraLarge: 28,
} as const;

export const ANDROID_SIZE = {
  chip: 32,
  topAppBar: 64,
  grabberWidth: 32,
  grabberHeight: 4,
} as const;

export const MOBILE_MOTION = {
  adjust: 120,
  enter: 200,
  exit: 150,
} as const;
