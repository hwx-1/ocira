import Constants from "expo-constants";
import { Platform } from "react-native";

export function mobileDeviceName(): string {
  const name = Constants.deviceName;
  if (typeof name === "string" && name.trim()) return name.trim().slice(0, 64);
  if (Platform.OS === "ios") return Platform.isPad ? "iPad" : "iPhone";
  if (Platform.OS === "android") return "Android";
  return "Ocira 移动端";
}
