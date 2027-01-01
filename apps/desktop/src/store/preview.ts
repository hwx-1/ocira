import { create } from "zustand";
import {
  isVisualPreviewKind,
  type PreviewKind,
  type PreviewSource,
  type PreviewTarget,
  type PreviewViewport,
  type PreviewViewMode
} from "../lib/preview-types";
import { useShell } from "./shell";

const MAX_PREVIEW_ITEMS = 12;

export interface OpenPreviewInput {
  id?: string;
  title: string;
  kind: PreviewKind;
  content: string;
  language?: string;
  source: PreviewSource;
  filePath?: string;
  artifactId?: string;
  mimeType?: string;
  size?: number;
  readOnly?: boolean;
  initialMode?: PreviewViewMode;
  /** 默认打开右侧「预览」面板；传 false 仅更新状态不强切 */
  activateDock?: boolean;
}

interface PreviewState {
  /** Workspace 的 RightDock 预览面板是否已挂载（用于 DocumentCards 决定走右侧分栏还是弹窗降级） */
  dockMounted: boolean;
  items: PreviewTarget[];
  activeId: string | null;
  modes: Record<string, PreviewViewMode>;
  viewports: Record<string, PreviewViewport>;
  tocOpen: boolean;
  setDockMounted: (mounted: boolean) => void;
  openPreview: (input: OpenPreviewInput) => string;
  updateContent: (id: string, content: string, options?: { dirty?: boolean; size?: number }) => void;
  markSaved: (id: string, content: string, size?: number) => void;
  setActive: (id: string) => void;
  closeItem: (id: string) => void;
  setMode: (id: string, mode: PreviewViewMode) => void;
  setViewport: (id: string, viewport: PreviewViewport) => void;
  setTocOpen: (open: boolean) => void;
}

function stablePreviewId(input: OpenPreviewInput): string {
  if (input.id) return input.id;
  if (input.filePath) return `file:${input.filePath}`;
  if (input.artifactId) return `artifact:${input.artifactId}`;
  // 轻量内容指纹：同一代码块重复点击复用已有预览项
  let hash = 2166136261;
  const key = `${input.kind}:${input.title}:${input.content.slice(0, 512)}`;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `code:${(hash >>> 0).toString(36)}`;
}

export const usePreviewStore = create<PreviewState>((set) => ({
  dockMounted: false,
  items: [],
  activeId: null,
  modes: {},
  viewports: {},
  tocOpen: true,

  setDockMounted(mounted) {
    set({ dockMounted: mounted });
  },

  openPreview(input) {
    const id = stablePreviewId(input);
    const defaultMode: PreviewViewMode = input.initialMode ?? (isVisualPreviewKind(input.kind) ? "preview" : "code");
    const target: PreviewTarget = {
      id,
      title: input.title,
      kind: input.kind,
      content: input.content,
      language: input.language,
      source: input.source,
      filePath: input.filePath,
      artifactId: input.artifactId,
      mimeType: input.mimeType,
      size: input.size,
      readOnly: input.readOnly,
      dirty: false,
      updatedAt: Date.now()
    };

    set((state) => {
      const exists = state.items.some((item) => item.id === id);
      const nextItems = exists
        ? state.items.map((item) => (item.id === id ? target : item))
        : [target, ...state.items].slice(0, MAX_PREVIEW_ITEMS);
      const keepIds = new Set(nextItems.map((item) => item.id));
      const nextModes: Record<string, PreviewViewMode> = {};
      const nextViewports: Record<string, PreviewViewport> = {};
      for (const keepId of keepIds) {
        if (state.modes[keepId]) nextModes[keepId] = state.modes[keepId];
        if (state.viewports[keepId]) nextViewports[keepId] = state.viewports[keepId];
      }
      if (!nextModes[id] || input.initialMode) nextModes[id] = defaultMode;
      if (!nextViewports[id]) nextViewports[id] = "responsive";
      return {
        items: nextItems,
        activeId: id,
        modes: nextModes,
        viewports: nextViewports
      };
    });

    if (input.activateDock !== false) {
      useShell.getState().openDockTab("preview");
    }
    return id;
  },

  updateContent(id, content, options) {
    set((state) => ({
      items: state.items.map((item) =>
        item.id === id
          ? {
              ...item,
              content,
              dirty: options?.dirty ?? item.dirty,
              size: options?.size ?? item.size,
              updatedAt: Date.now()
            }
          : item
      )
    }));
  },

  markSaved(id, content, size) {
    set((state) => ({
      items: state.items.map((item) =>
        item.id === id ? { ...item, content, dirty: false, size: size ?? item.size, updatedAt: Date.now() } : item
      )
    }));
  },

  setActive(id) {
    set({ activeId: id });
  },

  closeItem(id) {
    set((state) => {
      const idx = state.items.findIndex((item) => item.id === id);
      if (idx < 0) return state;
      const nextItems = state.items.filter((item) => item.id !== id);
      const nextActive =
        state.activeId === id
          ? (nextItems[Math.min(idx, nextItems.length - 1)]?.id ?? null)
          : state.activeId;
      const nextModes = { ...state.modes };
      const nextViewports = { ...state.viewports };
      delete nextModes[id];
      delete nextViewports[id];
      return { items: nextItems, activeId: nextActive, modes: nextModes, viewports: nextViewports };
    });
  },

  setMode(id, mode) {
    set((state) => ({ modes: { ...state.modes, [id]: mode } }));
  },

  setViewport(id, viewport) {
    set((state) => ({ viewports: { ...state.viewports, [id]: viewport } }));
  },

  setTocOpen(open) {
    set({ tocOpen: open });
  }
}));
