# 桌面界面：边界、焦点与弹窗

- 控件使用单一边界。独立输入使用 `oc-field`；带图标、搜索、地址栏或组合输入，由 `oc-field` 外壳负责色阶与焦点，内部填写元素用 `oc-field-inner`。不用全量 Tailwind Preflight，也不重置 Monaco、xterm 或内置网页。
- 按钮默认平面，次动作使用 `oc-button--subtle`，主动作使用 `oc-button--primary`，破坏性动作使用 `oc-button--danger`，无需用边框标记每个操作。使用可见的焦点和独立的选中语义；不能只靠颜色或鼠标悬停。
- 浮层使用 `oc-popover`。真正的模态窗使用 `oc-dialog-surface`、遮罩、标题及 `useDialogFocus`；优先聚焦取消或输入，关闭时还原触发点。同一层只保留一个遮罩；确有嵌套时 Esc 只处理顶层。非模态执行视图不限制主窗口焦点。
- 保留可拖动的分栏和标签长度把手、流程依赖线、进行中进度、代码差异和审批/风险提示。简化的是重复的装饰边缘。
- 验收时检查浅色、深色及窄/宽窗，覆盖搜索与地址、选项、按键焦点、读写表单、关闭弹窗和操作系统原生区域。浏览器预览不等同于 macOS WKWebView 或 Windows WebView2 真机验证。
