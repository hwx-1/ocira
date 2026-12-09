/**
 * stdio 传输模式下，stdout 是 JSON-RPC 专用通道，任何日志落到 stdout 都会破坏协议。
 * 本模块必须最先导入（ESM 按源码顺序求值），把 console.* 全部重定向到 stderr。
 */
if (process.env.MYAGENT_TRANSPORT === "stdio") {
  const toStderr = (...args: unknown[]) => {
    process.stderr.write(`${args.map((a) => (typeof a === "string" ? a : String(a))).join(" ")}\n`);
  };
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  console.warn = toStderr;
  console.error = toStderr;
}
