#!/usr/bin/env node
/**
 * 生成/校验插件内核改造前的协议与数据库基线。
 * 默认写入 .trae/specs/plugin-kernel-2/protocol-baseline.json；--check 只检查
 * 基线中的 RPC 方法、事件、设置分区、SQLite 表/列和导出类型是否被删除。
 * 新增项会作为 additions 输出，不阻断开发；删除必须先更新 parity 决策。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const protocolDir = path.join(root, "packages/protocol-sdk");
const rpcPath = path.join(protocolDir, "src/rpc.ts");
const settingsPath = path.join(protocolDir, "src/settings.ts");
const daemonSrc = path.join(root, "packages/agent-daemon/src");
const baselinePath = path.join(root, ".trae/specs/plugin-kernel-2/protocol-baseline.json");
const initialBaselinePath = path.join(root, ".trae/specs/plugin-kernel-2/protocol-baseline.initial.json");

function sourceFile(program, filePath) {
  const sf = program.getSourceFile(filePath);
  if (!sf) throw new Error(`无法读取 TypeScript 源文件: ${filePath}`);
  return sf;
}

function hasExportModifier(node) {
  return Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function collectProtocolExports(program) {
  const names = new Set();
  for (const sf of program.getSourceFiles()) {
    if (!sf.fileName.startsWith(path.join(protocolDir, "src")) || sf.fileName.includes("__tests__")) continue;
    for (const statement of sf.statements) {
      if (hasExportModifier(statement) && statement.name && ts.isIdentifier(statement.name)) {
        names.add(statement.name.text);
      }
      if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) names.add(element.name.text);
      }
    }
  }
  return [...names].sort();
}

function collectRpcMethods(sf) {
  const methods = new Set();
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(sf) === "RpcRequestSchema" && node.initializer) {
      function findMethod(current) {
        if (ts.isPropertyAssignment(current) && current.name.getText(sf) === "method") {
          const call = current.initializer;
          if (ts.isCallExpression(call) && call.arguments[0] && ts.isArrayLiteralExpression(call.arguments[0])) {
            for (const element of call.arguments[0].elements) {
              if (ts.isStringLiteral(element)) methods.add(element.text);
            }
          }
        }
        ts.forEachChild(current, findMethod);
      }
      findMethod(node.initializer);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  if (methods.size === 0) throw new Error("未提取到 RPC 方法");
  return [...methods].sort();
}

function collectDaemonEvents(program, sf) {
  const checker = program.getTypeChecker();
  const alias = sf.statements.find(
    (s) => ts.isTypeAliasDeclaration(s) && s.name.text === "DaemonEvent"
  );
  if (!alias) throw new Error("未找到 DaemonEvent 类型");
  const events = new Set();
  const visited = new Set();

  function collectFromType(type) {
    if (!type || visited.has(type.id)) return;
    visited.add(type.id);
    if (type.isUnionOrIntersection()) {
      for (const constituent of type.types) collectFromType(constituent);
      return;
    }
    const typeSymbol = type.getSymbol();
    if (!typeSymbol) return;
    const prop = checker.getPropertyOfType(type, "type");
    if (!prop) return;
    const declaration = prop.valueDeclaration ?? prop.declarations?.[0];
    if (!declaration) return;
    const propType = checker.getTypeOfSymbolAtLocation(prop, declaration);
    const literals = propType.isUnion() ? propType.types : [propType];
    for (const literal of literals) {
      if (literal.flags & ts.TypeFlags.StringLiteral) events.add(literal.value);
    }
  }

  collectFromType(checker.getTypeAtLocation(alias.name));
  if (events.size === 0) throw new Error("未提取到 DaemonEvent 事件");
  return [...events].sort();
}

function collectSettingsSections(sf) {
  const sections = new Set();
  function visit(node) {
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText(sf) === "plugins" &&
      node.initializer.getText(sf).includes("allowAll")
    ) {
      // 不在这里特殊处理：顶层 section 由下面的 EngineSettingsSchema 对象统一提取。
    }
    if (ts.isVariableDeclaration(node) && node.name.getText(sf) === "EngineSettingsSchema" && node.initializer) {
      const call = node.initializer;
      if (ts.isCallExpression(call) && ts.isObjectLiteralExpression(call.arguments[0])) {
        for (const property of call.arguments[0].properties) {
          if ((ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) && property.name) {
            sections.add(property.name.getText(sf));
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  if (sections.size === 0) throw new Error("未提取到 EngineSettings 分区");
  return [...sections].sort();
}

// Read the migration sources without importing the live daemon or opening a user database.
function readSchemaSources() {
  const schemaDir = path.join(daemonSrc, "db/schema");
  const files = fs.readdirSync(schemaDir)
    .filter(name => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .sort()
    .map(name => path.join(schemaDir, name));
  files.push(path.join(daemonSrc, "memory/storage/schema.ts"), path.join(daemonSrc, "plugin-registry/store.ts"));
  return files.map(file => fs.readFileSync(file, "utf8")).join("\n");
}

function collectSqliteTables(source) {
  const tables = {};
  const tablePattern = /CREATE TABLE IF NOT EXISTS\s+([a-zA-Z_][\w]*)\s*\(/g;
  let match;
  while ((match = tablePattern.exec(source))) {
    const table = match[1];
    const start = tablePattern.lastIndex;
    const endPattern = /\)\s*(?:WITHOUT\s+ROWID\s*)?;/gi;
    endPattern.lastIndex = start;
    const end = endPattern.exec(source)?.index ?? -1;
    if (end < 0) throw new Error(`无法确定表定义结束位置: ${table}`);
    const body = source.slice(start, end);
    const columns = [];
    for (const rawLine of body.split(/\n|,\s*(?=\w+\s+(?:TEXT|INTEGER|REAL|BLOB|NUMERIC)\b)/i)) {
      const line = rawLine.trim().replace(/,$/, "");
      const column = /^([a-zA-Z_][\w]*)\s+[A-Za-z]/.exec(line)?.[1];
      if (column && !["PRIMARY", "UNIQUE", "FOREIGN", "CHECK", "CONSTRAINT"].includes(column)) {
        columns.push(column);
      }
    }
    tables[table] = columns;
  }
  if (Object.keys(tables).length === 0) throw new Error("未提取到 SQLite 表");
  return Object.fromEntries(Object.entries(tables).sort(([a], [b]) => a.localeCompare(b)));
}

function diffRemoved(baseline, current) {
  const removed = {};
  for (const key of ["rpcMethods", "daemonEvents", "settingsSections", "protocolExports"]) {
    const before = new Set(baseline[key] ?? []);
    const after = new Set(current[key] ?? []);
    const missing = [...before].filter((item) => !after.has(item)).sort();
    if (missing.length) removed[key] = missing;
  }
  const missingTables = {};
  for (const [table, columns] of Object.entries(baseline.sqliteTables ?? {})) {
    if (!current.sqliteTables[table]) {
      missingTables[table] = columns;
      continue;
    }
    const after = new Set(current.sqliteTables[table]);
    const missingColumns = columns.filter((column) => !after.has(column));
    if (missingColumns.length) missingTables[table] = missingColumns;
  }
  if (Object.keys(missingTables).length) removed.sqliteTables = missingTables;
  return removed;
}

function main() {
  const configPath = path.join(protocolDir, "tsconfig.json");
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configFile.error) throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, protocolDir);
  const program = ts.createProgram(parsed.fileNames, { ...parsed.options, noEmit: true });
  const rpcSf = sourceFile(program, rpcPath);
  const settingsSf = sourceFile(program, settingsPath);
  const current = {
    schemaVersion: 1,
    rpcMethods: collectRpcMethods(rpcSf),
    daemonEvents: collectDaemonEvents(program, rpcSf),
    settingsSections: collectSettingsSections(settingsSf),
    sqliteTables: collectSqliteTables(readSchemaSources()),
    protocolExports: collectProtocolExports(program)
  };

  if (process.argv.includes("--check")) {
    const checkPath = process.argv.includes("--initial") ? initialBaselinePath : baselinePath;
    if (!fs.existsSync(checkPath)) throw new Error(`基线不存在: ${checkPath}`);
    const baseline = JSON.parse(fs.readFileSync(checkPath, "utf8"));
    const removed = diffRemoved(baseline, current);
    const added = {
      rpcMethods: current.rpcMethods.filter((x) => !baseline.rpcMethods.includes(x)),
      daemonEvents: current.daemonEvents.filter((x) => !baseline.daemonEvents.includes(x)),
      settingsSections: current.settingsSections.filter((x) => !baseline.settingsSections.includes(x)),
      protocolExports: current.protocolExports.filter((x) => !baseline.protocolExports.includes(x)),
      sqliteTables: Object.keys(current.sqliteTables).filter((x) => !baseline.sqliteTables[x])
    };
    console.log(JSON.stringify({ removed, added }, null, 2));
    if (Object.keys(removed).length) {
      console.error("协议基线存在删除项；如属有意变更，必须在 parity 任务中记录兼容方案。");
      process.exitCode = 1;
      return;
    }
    console.log(
      `基线校验通过：${current.rpcMethods.length} RPC、${current.daemonEvents.length} 事件、` +
      `${Object.keys(current.sqliteTables).length} 张表、${current.protocolExports.length} 个导出。`
    );
    return;
  }

  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  if (!fs.existsSync(initialBaselinePath)) {
    fs.writeFileSync(initialBaselinePath, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    console.log(`初始 parity 基线已冻结: ${path.relative(root, initialBaselinePath)}`);
  } else {
    console.log(`初始 parity 基线保持不变: ${path.relative(root, initialBaselinePath)}`);
  }
  fs.writeFileSync(baselinePath, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
  console.log(
    `已写入滚动快照 ${path.relative(root, baselinePath)}：${current.rpcMethods.length} RPC、` +
    `${current.daemonEvents.length} 事件、${current.settingsSections.length} 设置分区、` +
    `${Object.keys(current.sqliteTables).length} 张表、${current.protocolExports.length} 个导出。`
  );
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
}
