import { useCallback, useEffect, useRef, useState } from "react";
import { groupAccess } from "@/groups/group-chat";
import type { MobileBotInfo } from "@/lib/types";
import { useRemote } from "../state/remote";

/** A profile edit can arrive while a group is loading. Only apply the most recent Bot list. */
export function useGroupBots() {
  const { active, peerOnline, request, subscribeEvents, capabilities } = useRemote();
  const readable = peerOnline && groupAccess(capabilities).read;
  const [bots, setBots] = useState<Record<string, MobileBotInfo>>({});
  const revision = useRef(0);

  const refreshBots = useCallback(async () => {
    if (!readable) return;
    const ticket = ++revision.current;
    const list = await request<MobileBotInfo[]>("bot.list");
    if (ticket !== revision.current || !Array.isArray(list)) return;
    setBots(Object.fromEntries(list.map(bot => [bot.id, bot])));
  }, [request, readable, active?.pairingId]);

  useEffect(() => {
    setBots({});
  }, [active?.pairingId, readable]);

  useEffect(() => {
    const unsubscribe = subscribeEvents(event => {
      if (readable && event.type === "bot.updated") {
        // A notification should not reset the message list or discard existing portraits on a failed refresh.
        void refreshBots().catch(() => undefined);
      }
    });
    return () => {
      revision.current++;
      unsubscribe();
    };
  }, [active?.pairingId, readable, refreshBots, subscribeEvents]);

  return { bots, refreshBots };
}
