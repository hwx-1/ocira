import { useEffect, useRef, useState } from "react";

export function mergeSettingsDraft<T>(draft: T, previous: T, incoming: T): T {
  return Object.is(draft, previous) ? incoming : draft;
}

/** Keep an unsaved text field on failed updates or unrelated engine refreshes.
 * The engine's authoritative value only replaces a clean local draft. */
export function useSettingsDraft<T>(saved: T) {
  const previous = useRef(saved);
  const [draft, setDraft] = useState(saved);
  useEffect(() => {
    const prior = previous.current;
    previous.current = saved;
    setDraft(current => mergeSettingsDraft(current, prior, saved));
  }, [saved]);
  return { draft, setDraft, dirty: !Object.is(draft, saved), restore: () => setDraft(saved) };
}
