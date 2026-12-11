export const inject = ["tools", "private.sessions"];

export function apply() {
  throw new Error("private service must not be loaded");
}
