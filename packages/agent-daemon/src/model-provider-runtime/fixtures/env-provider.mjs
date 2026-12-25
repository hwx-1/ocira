import fs from "node:fs";

const PROTOCOL = 1;
const sensitiveKeys = [
  "MYAGENT_CLOUD_SESSION", "MYAGENT_CLOUD_ACCESS_TOKEN", "CLOUD_REFRESH_TOKEN",
  "MYAGENT_REFRESH_TOKEN", "REMOTE_E2EE_PRIVATE_KEY", "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "AWS_SECRET_ACCESS_KEY",
  "DASHSCOPE_API_KEY"
];

function send(frame) {
  process.stdout.write(`${JSON.stringify({ protocol: PROTOCOL, ...frame })}\n`);
}

async function denied(method) {
  const id = `child-${method}`;
  const response = new Promise((resolve) => {
    const onData = (chunk) => {
      for (const line of String(chunk).split("\n").filter(Boolean)) {
        const message = JSON.parse(line);
        if (message.id !== id) continue;
        process.stdin.off("data", onData);
        resolve(message.error ? `${message.error.code}: ${message.error.message}` : "allowed");
      }
    };
    process.stdin.on("data", onData);
  });
  send({ id, method, params: {} });
  return response;
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", async (chunk) => {
  for (const line of String(chunk).split("\n").filter(Boolean)) {
    const message = JSON.parse(line);
    if (message.method === "provider.hello") send({ id: message.id, result: { ok: true, protocol: PROTOCOL } });
    if (message.method === "models.list") send({ id: message.id, result: { models: [{ id: "env-probe", capabilities: ["tool_use"] }] } });
    if (message.method === "provider.shutdown") {
      send({ id: message.id, result: { ok: true } });
      setTimeout(() => process.exit(0), 10);
    }
    if (message.method === "test.security") {
      let cloudFile = "not-read";
      try {
        cloudFile = fs.readFileSync(message.params.cloudSessionPath, "utf8");
      } catch (error) {
        cloudFile = error.code ?? "read-failed";
      }
      const modelInvoke = await denied("capability.model.invoke");
      const sessionRead = await denied("capability.session.read");
      send({
        id: message.id,
        result: {
          pid: process.pid,
          presentSensitiveKeys: sensitiveKeys.filter((key) => process.env[key] !== undefined),
          visible: process.env.PROVIDER_TEST_VISIBLE,
          sample: fs.readFileSync(message.params.sample, "utf8"),
          modelInvoke,
          sessionRead,
          cloudFile
        }
      });
    }
  }
});
