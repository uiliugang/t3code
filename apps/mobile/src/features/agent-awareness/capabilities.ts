import Constants from "expo-constants";
import { Platform } from "react-native";
import { personalRelaySession } from "../cloud/mobileRelay";
import {
  androidFirebaseProjectId,
  supportsAndroidAgentNotifications,
} from "./androidNotifications";

export function supportsRelayPush() {
  const personal = personalRelaySession();
  if (!personal) return true;
  return (
    Platform.OS === "android" &&
    !!personal.fcmProjectId &&
    personal.fcmProjectId !== "t3-code" &&
    personal.fcmProjectId === androidFirebaseProjectId()
  );
}

export function supportsAgentAwarenessPush() {
  if (!supportsRelayPush()) return false;
  return Platform.OS === "android"
    ? supportsAndroidAgentNotifications()
    : Platform.OS === "ios" && Constants.expoConfig?.extra?.iosPersonalTeamBuild !== true;
}
