import { useRef, useState } from "react";
import { useLocalSearchParams, useRouter } from "expo-router";
import { Button, Screen } from "@/components/ui";
import { useRemote } from "@/state/remote";
import { Room } from "../../src/groups/Room";
import type { Draft } from "../../src/groups/message";

export default function GroupRoute() {
  const router = useRouter();
  const { id, fresh, created, pairing } = useLocalSearchParams<{ id: string; pairing?: string; fresh?: string; created?: string }>();
  const { active } = useRemote();
  if (pairing && pairing !== active?.pairingId) return <Screen style={{ justifyContent: "center" }}>
    <Button label="查看配对设备" variant="ghost" onPress={() => router.replace("/(tabs)/settings")} />
  </Screen>;
  return <Group key={active?.pairingId + ":" + id} id={id} fresh={fresh === "1"} created={created === "1"} />;
}

function Group({ id, fresh, created }: { id: string; fresh: boolean; created: boolean }) {
  const drafts = useRef(new Map<string, Draft>());
  const [thread, setThread] = useState("");
  const [start, setStart] = useState(fresh);
  return <Room key={thread} groupId={id} threadId={thread || undefined} initial={drafts.current.get(thread)}
    fresh={start} created={created && !thread} switchTo={(next, draft) => {
      drafts.current.set(thread, draft);
      setStart(false);
      setThread(next);
    }} />;
}
