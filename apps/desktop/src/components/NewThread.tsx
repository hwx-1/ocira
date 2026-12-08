import React from "react";
import { FolderSearch, ShieldCheck, TestTubeDiagonal } from "lucide-react";
import { baseName } from "../lib/workspace-types";

interface NewThreadProps {
  workspace: string;
  composer: React.ReactNode;
  onSuggestion: (prompt: string) => void;
}

const SUGGESTIONS = [
  { icon: <FolderSearch size={14} />, text: "梳理当前项目的目录结构与架构，生成一份 README" },
  { icon: <TestTubeDiagonal size={14} />, text: "运行测试与类型检查，修复所有失败用例" },
  { icon: <ShieldCheck size={14} />, text: "审查未提交代码的安全风险与潜在 Bug" }
];

/** Codex 式新建任务空状态：居中品牌标识 + Let's build + 输入框 + 建议任务 */
export function NewThread({ workspace, composer, onSuggestion }: NewThreadProps) {
  return (
    <div className="main-area">
      <div className="new-thread">
        <svg className="brand-mark" width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
          <path d="M12 3v18" />
          <path d="M4.2 7.5l15.6 9" />
          <path d="M4.2 16.5l15.6-9" />
        </svg>
        <h1>开始构建</h1>
        <p className="sub">{workspace.trim() ? baseName(workspace) : "选择云端项目目录，派发第一个工程任务"}</p>
        <div className="composer-wrap">{composer}</div>
        <div className="suggestions">
          {SUGGESTIONS.map((s) => (
            <button type="button" key={s.text} className="suggestion-row" onClick={() => onSuggestion(s.text)}>
              {s.icon}
              <span>{s.text}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}