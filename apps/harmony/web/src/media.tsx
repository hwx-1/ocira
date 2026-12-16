import { useCallback, useEffect, useRef, useState } from "react";
import { invoke, listen } from "./bridge";

type Permission = { granted: boolean; canAskAgain: boolean };
type FileData = { name: string; mimeType: string; size: number; base64: string };
const pickerTimeout = 10 * 60_000;

// Harmony's system photo picker grants access only to the selected assets.
export const requestMediaLibraryPermissionsAsync = async () => ({ granted: true, canAskAgain: true });
export const requestCameraPermissionsAsync = () => invoke<Permission>("permissions.request", { name: "camera" });
export function useCameraPermissions() {
  const [permission, update] = useState<Permission | null>(null);
  const generation = useRef(0);
  const asking = useRef<Promise<Permission> | null>(null);
  const refresh = useCallback(async () => {
    if (asking.current) return asking.current;
    const read = ++generation.current;
    const result = await invoke<Permission>("permissions.check", { name: "camera" });
    if (read === generation.current) update(result);
    return result;
  }, []);
  const request = useCallback(() => {
    if (asking.current) return asking.current;
    generation.current++;
    const pending = requestCameraPermissionsAsync().then(result => {
      update(result);
      return result;
    }).finally(() => { asking.current = null; });
    asking.current = pending;
    return pending;
  }, []);
  useEffect(() => { void refresh().catch(() => {}); }, [refresh]);
  return [permission, request, refresh] as const;
}

let scans = 0;
export const scanInProgress = () => scans > 0;
interface ScanProps {
  onBarcodeScanned: (result: { data: string }) => void;
  onMountError: (error: {message: string}) => void;
}
export function CameraView(props: ScanProps) {
  const latest = useRef(props);
  latest.current = props;
  useEffect(() => {
    let active = true;
    scans++;
    void invoke<string | null>("scan", {}, pickerTimeout).then(data => {
      if (active && data) latest.current.onBarcodeScanned({ data });
      else if (active) latest.current.onMountError({ message: "scan-cancelled" });
    }, () => {
      if (active) latest.current.onMountError({ message: "scan-error" });
    }).finally(() => { scans--; });
    return () => { active = false; };
  }, []);
  return null;
}

async function pick(method: string, limit: number) {
  const files = await invoke<FileData[]>(method, { limit: Math.min(4, Math.max(1, limit)) }, pickerTimeout);
  const assets = files.map(file => {
    const mime = /^[\w.+-]+\/[\w.+-]+$/.test(file.mimeType) ? file.mimeType : "application/octet-stream";
    return { ...file, fileName: file.name, uri: "data:" + mime + ";base64," + file.base64 };
  });
  return { canceled: !assets.length, assets };
}
export const launchImageLibraryAsync = ({ selectionLimit = 1 }) => pick("pick.images", selectionLimit);
export const launchCameraAsync = () => pick("pick.camera", 1);
export const getDocumentAsync = ({ multiple = false }) => pick("pick.files", multiple ? 4 : 1);

function speech(command: string, params: Record<string, unknown> = {}) {
  void invoke("speech." + command, params).catch(error => {
    window.__ociraEvent("speech.error", { error: "service", message: error.message });
  });
}
export const ExpoSpeechRecognitionModule = {
  requestPermissionsAsync: () => invoke<Permission>("permissions.request", { name: "microphone" }),
  start: ({ lang }: { lang: string }) => speech("start", { lang }),
  stop: () => speech("stop"),
  abort: () => speech("abort")
};
export function useSpeechRecognitionEvent(name: string, listener: (event: unknown) => void) {
  const current = useRef(listener);
  current.current = listener;
  useEffect(() => listen("speech." + name, event => current.current(event)), [name]);
}
