import { KeyboardProvider } from "react-native-keyboard-controller";
import { KeyboardFrameProvider } from "@/navigation/KeyboardViewport";
import Root from "@shared/app/_layout";

export default function Layout() {
  return <KeyboardProvider preload={false}>
    <KeyboardFrameProvider><Root /></KeyboardFrameProvider>
  </KeyboardProvider>;
}
