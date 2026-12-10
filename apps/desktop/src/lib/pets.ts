/**
 * 设置页「宠物」：8 个内置 + 1 个自定义（emoji 或短文本）。
 * 只负责「显示什么」；显示开关、快捷键与任务状态驱动在 PetOverlay / Workspace 里。
 */

export interface BuiltinPet {
  id: string;
  emoji: string;
  name: string;
}

export const CUSTOM_PET_ID = "custom";

export const BUILTIN_PETS: BuiltinPet[] = [
  { id: "codex", emoji: "🤖", name: "Codex" },
  { id: "cat", emoji: "🐱", name: "Cat" },
  { id: "dog", emoji: "🐶", name: "Dog" },
  { id: "fox", emoji: "🦊", name: "Fox" },
  { id: "octopus", emoji: "🐙", name: "Octopus" },
  { id: "ghost", emoji: "👻", name: "Ghost" },
  { id: "owl", emoji: "🦉", name: "Owl" },
  { id: "dragon", emoji: "🐲", name: "Dragon" }
];

/** 当前宠物要显示的字符（自定义为空时回落到章鱼） */
export function petGlyph(petId: string, custom: string): string {
  if (petId === CUSTOM_PET_ID) return custom.trim() || "🐙";
  return BUILTIN_PETS.find((pet) => pet.id === petId)?.emoji ?? "🤖";
}
