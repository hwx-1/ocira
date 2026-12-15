// 两个入口都要在首帧前选好窗口底色；React 挂载后由 applyPrefs 接管主题与系统切换。
(() => {
  const root = document.documentElement;
  let prefs;
  try {
    prefs = JSON.parse(localStorage.getItem("myagent.desktop.prefs"));
  } catch {
    // 存储不可用或内容损坏时跟随系统。
  }
  const mode = prefs?.theme === "dark" || prefs?.theme === "light"
    ? prefs.theme
    : matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  root.dataset.theme = mode;
  const color = prefs?.[mode + "Palette"]?.background ?? prefs?.background;
  if (typeof color === "string" && window.CSS?.supports?.("color", color)) {
    root.style.setProperty("--bg-main", color);
  }
})();
