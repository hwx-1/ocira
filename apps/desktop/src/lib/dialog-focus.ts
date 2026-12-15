import { useCallback, useLayoutEffect, useRef } from "react";

interface DialogFocusOptions {
  onClose: () => void;
  enabled?: boolean;
  initialFocus?: string;
}

const FOCUSABLE = [
  "a[href]", "button:not([disabled])", "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])", "textarea:not([disabled])", "[tabindex]", "[contenteditable='true']"
].join(",");
const stack: symbol[] = [];
const ownedPortals = new Map<HTMLElement, () => HTMLElement | null>();

/** Register a genuine overlay owned by a control inside a dialog, without
 *  relocating a body portal into a clipping container. */
export function useDialogPortalRef<T extends HTMLElement = HTMLDivElement>(getOwner: () => HTMLElement | null) {
  const ownerRef = useRef(getOwner);
  ownerRef.current = getOwner;
  const nodeRef = useRef<T | null>(null);
  return useCallback((node: T | null) => {
    if (nodeRef.current) ownedPortals.delete(nodeRef.current);
    nodeRef.current = node;
    if (node) ownedPortals.set(node, () => ownerRef.current());
  }, []);
}


function tabbables(panel: HTMLElement) {
  return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((node) =>
    node.tabIndex >= 0 && !node.closest("[inert], [aria-hidden='true']") &&
    node.getClientRects().length > 0 && getComputedStyle(node).visibility !== "hidden"
  );
}

/** Keep keyboard focus inside the top modal only. Remove old global Escape handlers
 *  when adopting this hook so one keystroke never dismisses two layers. */
export function useDialogFocus({ onClose, enabled = true, initialFocus }: DialogFocusOptions) {
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const focusSelector = useRef(initialFocus);
  focusSelector.current = initialFocus;

  useLayoutEffect(() => {
    if (!enabled || !panelRef.current) return;
    const panel = panelRef.current;
    const id = Symbol();
    const original = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    stack.push(id);
    if (!panel.hasAttribute("tabindex")) panel.tabIndex = -1;
    const isTop = () => stack.at(-1) === id;
    function ownedRoots() {
      return [...ownedPortals].flatMap(([root, owner]) => {
        const trigger = owner();
        return trigger && panel.contains(trigger) && root.isConnected ? [root] : [];
      });
    }
    const contains = (node: Node | null) => Boolean(node && (panel.contains(node) || ownedRoots().some((root) => root.contains(node))));
    const focusInitial = () => {
      if (!isTop()) return;
      const selected = focusSelector.current ? panel.querySelector<HTMLElement>(focusSelector.current) : null;
      (selected ?? tabbables(panel)[0] ?? panel).focus({ preventScroll: true });
    };
    // Don't override a React autoFocus choice in the panel.
    if (!panel.contains(document.activeElement)) focusInitial();

    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTop() || event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const nodes = [...tabbables(panel), ...ownedRoots().flatMap(tabbables)];
      const first = nodes[0];
      const last = nodes.at(-1);
      const focused = document.activeElement;
      if (!first) {
        event.preventDefault();
        panel.focus({ preventScroll: true });
      } else if (!contains(focused) || focused === panel || (event.shiftKey ? focused === first : focused === last)) {
        event.preventDefault();
        (event.shiftKey ? last! : first).focus({ preventScroll: true });
      }
    };

    // Document bubbling lets a nested input/menu consume Escape first; the window
    // (including app-global keyboard handlers) never receives a consumed key.
    document.addEventListener("keydown", onKeyDown);
    const focusOutside = (event: FocusEvent) => {
      if (!isTop() || !(event.target instanceof Node) || contains(event.target)) return;
      // Native dialog prompts briefly move focus out of this document.
      if (document.hasFocus()) focusInitial();
    };
    document.addEventListener("focusin", focusOutside);

    return () => {
      const wasTop = isTop();
      const index = stack.indexOf(id);
      if (index >= 0) stack.splice(index, 1);
      document.removeEventListener("focusin", focusOutside);
      document.removeEventListener("keydown", onKeyDown);
      if (wasTop && original?.isConnected && original.getClientRects().length > 0) {
        original.focus({ preventScroll: true });
      }
    };
  }, [enabled]);

  return panelRef;
}
