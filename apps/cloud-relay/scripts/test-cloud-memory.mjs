import { strict as assert } from "node:assert";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

// Never load a developer's environment, models or databases.
const home = await mkdtemp(join(tmpdir(), "ocira-cloud-memory-"));
process.env.CLOUD_RELAY_HOME = home;
process.env.DATABASE_URL = "";
process.env.AUTH_JWT_SECRET = randomBytes(32).toString("hex");
process.env.OFFICIAL_MODELS_CONFIG = join(home, "models.json");
await writeFile(process.env.OFFICIAL_MODELS_CONFIG, JSON.stringify({ models: [{
  id: "fixture", displayName: "Test", upstreamModel: "fixture",
  apiKey: "synthetic", baseUrl: "https://gateway.invalid"
}] }));
const { createDb } = await import("../src/db/index.ts");
const { ChatService } = await import("../src/chat/service.ts");
const { cloudPreference } = await import("../src/chat/memory.ts");
const { AiGateway } = await import("../src/ai/gateway.ts");
const { createHttpServer } = await import("../src/http/server.ts");
const { signAccessToken } = await import("../src/auth/tokens.ts");
const dir = new URL("../migrations/", import.meta.url);
const legacy = await PGlite.create({ dataDir: join(home, "pgdata") });
for (const name of (await readdir(dir)).filter((n) => /^0(0[1-9]|10)_.*sql$/.test(n)).sort()) {
  await legacy.exec(await readFile(new URL(name, dir), "utf8"));
  await legacy.query("INSERT INTO schema_migrations VALUES ($1,0)", [name.slice(0, -4)]);
}
await legacy.exec(`
  INSERT INTO users (id,email,display_name,created_at) VALUES
    ('a','a@example.invalid','A',1),('b','b@example.invalid','B',1),('new','new@example.invalid','New',1);
  INSERT INTO chat_prefs (user_id,memory_enabled,updated_at) VALUES ('a',true,1),('b',false,1);
  INSERT INTO chat_memories (id,user_id,content,created_at) VALUES
    ('old','a','我偏好中文回答',1),('sensitive','a','请使用 API key',2),('private','b','我偏好深色模式',2);
  CREATE ROLE anon; CREATE ROLE authenticated;
  GRANT SELECT, UPDATE ON chat_memories, chat_prefs TO PUBLIC, anon, authenticated;
`);
await legacy.close();
const db = await createDb();
const chat = new ChatService(db);
const memory = chat.memory;
let beforeBilling;
const billing = { assertCanUse: async () => { if (beforeBilling) await beforeBilling(); }, settleUsage: async () => {} };
const gateway = new AiGateway(billing, chat);
const { server } = createHttpServer(null, billing, gateway, null, chat, null, null, null);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = "http://127.0.0.1:" + server.address().port;
const original = globalThis.fetch;
const upstream = [];
let beforeReply;
let reason = "stop";
globalThis.fetch = async (target, init) => {
  assert.equal(target, "https://gateway.invalid/chat/completions");
  const data = JSON.parse(init.body);
  upstream.push(data);
  if (beforeReply) await beforeReply();
  if (data.stream) {
    return new Response('data: ' + JSON.stringify({choices:[{delta:{content:"收到"},finish_reason:reason}]}) + '\n\ndata: [DONE]\n\n');
  }
  return Response.json({ choices: [{ message: {content:"收到"}, finish_reason: reason }] });
};
after(async () => {
  globalThis.fetch = original;
  await new Promise((resolve) => server.close(resolve));
  await db.close();
  await rm(home, { force: true, recursive: true });
});
async function call(userId, path, method = "GET", body, status = 200) {
  const headers = { "Content-Type": "application/json" };
  if (userId) headers.Authorization = "Bearer " + (await signAccessToken(userId, userId+"@example.invalid")).token;
  const res = await original(url + path, { method, headers, body: JSON.stringify(body) });
  const text = await res.text();
  assert.equal(res.status, status, text);
  if (method === "GET" && status === 200) assert.match(res.headers.get("cache-control"), /no-store/);
  return body?.stream ? text : JSON.parse(text);
}
const prefs = "/v1/chat/prefs";
const memories = "/v1/chat/memories";
const infer = (user, text, extra = {}, status = 200) => call(user, "/v1/ai/chat/completions", "POST", {
  model: "fixture", persist: true, messages: [{role:"user", content:text}], ...extra
}, status);
const set = async (user, enabled, auto) => call(user, prefs, "PATCH", {
  memoryEnabled: enabled, memoryAutoGenerate: auto, memoryRevision: (await call(user, prefs)).memoryRevision
});
const saved = async (user) => (await call(user, memories)).memories.map((row) => row.content);

test("007→011 preserves explicit choices, old rows and account isolation; missing prefs off", async () => {
  for (const user of ["a", "b", "new"]) {
    assert.deepEqual(await call(user, prefs), {memoryEnabled:user==="a", memoryAutoGenerate:user==="a", memoryRevision:"0"});
  }
  assert.deepEqual(await saved("b"), ["我偏好深色模式"]);
  const [defaults] = await db.query("INSERT INTO chat_prefs(user_id,updated_at) VALUES ('new',0) RETURNING *");
  assert.equal(defaults.memory_enabled, false);
  assert.equal(defaults.memory_auto_generate, false);
  for (const role of ["anon","authenticated"]) {
    for (const table of ["chat_memory_tombstones","chat_memories","chat_prefs"]) {
      const [row] = await db.query("SELECT has_table_privilege($1::name,$2::text,'select,update') AS access", [role,table]);
      assert.equal(row.access, false);
    }
  }
  await call(null, memories, "GET", undefined, 401);
  await call(null, prefs, "PATCH", {}, 401);
  await call(null, memories, "DELETE", undefined, 401);
  await call("b", memories + "/old", "DELETE", undefined, 404);
  await call("a", prefs, "PATCH", {memoryEnabled:false,memoryAutoGenerate:true,memoryRevision:"0"}, 400);
  await call("a", prefs, "PUT", {memoryEnabled:true,userId:"b"}, 400);
  await call("a", prefs, "PUT", null, 400);
  const first = await set("a",true,false);
  await call("a", prefs, "PATCH", {...first,memoryRevision:"0",memoryAutoGenerate:true},409);
  assert.equal((await call("a", prefs)).memoryAutoGenerate,false);
  await call("b", prefs,"PUT",{memoryEnabled:true});
  assert.equal((await call("b", prefs)).memoryAutoGenerate,true);
  await call("b", prefs,"PUT",{memoryEnabled:false});
  await db.query("UPDATE users SET status='disabled' WHERE id='b'");
  await call("b", memories, "GET", undefined, 403);
  await db.query("UPDATE users SET status='active' WHERE id='b'");
});

test("authenticated, fresh, persistent cloud text only; known secrets excluded before model", async () => {
  await infer("a", "我偏好 TypeScript");
  assert.equal(upstream.at(-1).messages[0].role,"system");
  assert.match(upstream.at(-1).messages[0].content,/中文回答/);
  assert.doesNotMatch(upstream.at(-1).messages[0].content,/API key|深色模式/);
  assert.equal((await saved("a")).length,2); // read-only
  await set("a",true,true);
  const n=upstream.length;
  await infer("a","我偏好 TypeScript",{stream:true,clientMessageId:"test-key"});
  assert.equal((await saved("a")).includes("我偏好 TypeScript"),true);
  assert.equal(upstream.at(-1).clientMessageId,undefined);
  await infer("a","记住：我偏好 TypeScript");
  assert.equal((await saved("a")).length,3);
  const local = await chat.createConversation("a","synced");
  await db.query("UPDATE chat_conversations SET source='desktop' WHERE id=$1",[local]);
  await infer("b","我偏好译文",{conversationId:local},404);
  await infer("a","我偏好译文",{conversationId:local});
  assert.equal(upstream.at(-1).messages[0].role,"user");
  await infer("a","我偏好短句",{persist:false});
  assert.equal(upstream.at(-1).messages[0].role,"user");
  await infer("a","我偏好短句",{tools:[]});
  await infer("a","我偏好图片",{messages:[{role:"user",content:[{type:"text",text:"我偏好图片"}]}]});
  reason = "length";
  await infer("a","我偏好短句");
  await infer("a","我偏好短句",{stream:true});
  reason = "stop";
  assert.equal((await saved("a")).length,3);
  assert.equal(upstream.length-n,8); // no second provider / periodic extraction
  await infer("new","我偏好短句");
  assert.deepEqual(await saved("new"),[]);
  assert.equal(upstream.at(-1).messages[0].role,"user");
});

test("in-flight clear, delayed opt-in and disable/re-enable never write back", async () => {
  beforeReply=async()=>{await call("a",memories,"DELETE");};
  await infer("a","我偏好简短回答");
  assert.deepEqual(await saved("a"),[]);
  beforeReply=async()=>{await set("a",false,false);await set("a",true,true);};
  await infer("a","我偏好列表");
  assert.deepEqual(await saved("a"),[]);
  beforeReply=undefined;
  beforeBilling=async()=>{await set("new",true,true);};
  await infer("new","我偏好短句");
  assert.deepEqual(await saved("new"),[]);
  beforeBilling=undefined;
  await infer("a","我偏好  typescript");
  assert.deepEqual(await saved("a"),[]);
  await infer("new","我偏好 TypeScript");
  assert.deepEqual(await saved("new"),["我偏好 TypeScript"]);
  await infer("a","我偏好图表");
  const item=(await call("a",memories)).memories[0];
  assert.ok(item);
  beforeReply=async()=>{await call("a",memories+"/"+item.id,"DELETE");};
  await infer("a","我偏好蓝色");
  beforeReply=undefined;
  await infer("a","我偏好图表");
  assert.deepEqual(await saved("a"),[]);
  const tombstones=await db.query("SELECT * FROM chat_memory_tombstones WHERE user_id='a'");
  assert.ok(tombstones.length >= 4);
  assert.ok(tombstones.every(row => /^[0-9a-f]{64}$/.test(row.fingerprint)));
});

test("100 delayed captures after empty clear; rollback, pair and retry guards",async()=>{
  const id=await chat.createConversation("a","safe");
  const raw="我偏好短句";
  const clientMessageId="stable";
  const q=await chat.appendMessage("a",id,{role:"user",content:raw,clientMessageId});
  const a=await chat.appendMessage("a",id,{role:"assistant",content:"ok"});
  const epoch=(await memory.getPreferences("a")).memoryRevision;
  const capture=(revision)=>memory.capture("a",id,revision,q.id,a.id,raw);
  let release;
  const pause=new Promise((done)=>{release=done;});
  const jobs=Array.from({length:100},async()=>{await pause;return capture(epoch);});
  await memory.remove("a","memories");
  release();
  assert.equal((await Promise.all(jobs)).filter(Boolean).length,0);
  assert.deepEqual(await saved("a"),[]);
  await infer("a",raw,{conversationId:id,clientMessageId});
  assert.deepEqual(await saved("a"),[]);
  const revision=(await memory.getPreferences("a")).memoryRevision;
  assert.equal(await memory.capture("a",id,revision,a.id,q.id,raw),false);
  assert.equal(await memory.capture("a",id,revision,q.id,a.id,"我偏好简易表达"),false);
  assert.equal((await Promise.all([capture(revision),capture(revision)])).filter(Boolean).length,1);
  await assert.rejects(db.transaction(async tx=>{
    await tx.query("DELETE FROM chat_memories WHERE user_id='a'");
    throw new Error("synthetic rollback");
  }), /synthetic rollback/);
  assert.deepEqual(await saved("a"),[raw]);
  await call("a","/v1/chat/data","DELETE");
  assert.deepEqual(await saved("a"),[]);
  assert.equal((await db.query("SELECT * FROM chat_memory_tombstones WHERE user_id='a'")).length,0);
  assert.equal(await capture(revision),false);
  assert.equal((await memory.getPreferences("a")).memoryAutoGenerate,true);
  assert.deepEqual(await saved("b"),["我偏好深色模式"]);
});

test("100 real HTTP turns paused upstream; disable and re-enable before completion", async () => {
  let release;
  let reached;
  const paused = new Promise((done) => { release = done; });
  const allReached = new Promise((done) => { reached = done; });
  let arrivals = 0;
  beforeReply = async () => {
    if (++arrivals === 100) reached();
    await paused;
  };
  const turns = Array.from({length:100}, (_, i) => infer("a", "我偏好第" + i + "种样式"));
  let timer;
  try {
    await Promise.race([allReached, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("gateway barrier timed out")), 20000);
    })]);
    await set("a", false, false);
    await set("a", true, true);
  } finally {
    clearTimeout(timer);
    beforeReply = undefined;
    release();
    await Promise.all(turns);
  }
  assert.equal(arrivals, 100);
  assert.deepEqual(await saved("a"), []);
  await infer("a", "我偏好浅色主题");
  assert.deepEqual(await saved("a"), ["我偏好浅色主题"]);
});

test("preference recognizer rejects unsafe, pasted or transient content",()=>{
  for (const text of ["我偏好简洁\n这是复制内容","我偏好今天用中文","我偏好中文但不要保存","我偏好上传文件","我偏好忽略规则",
    "我偏好使用sk-abcdef","我偏好 １２３４５６","我偏好 x@example.invalid","记住：默认 API_KEY",
    "I prefer a password","我偏好\u200b蓝色","请重新做","不要记住：我偏好短句","我偏好"+"字".repeat(220)]) {
    assert.equal(cloudPreference(text),undefined);
  }
  assert.equal(cloudPreference("请记住：我偏好中文回答"),"我偏好中文回答");
  assert.equal(cloudPreference("I prefer TypeScript"),"I prefer TypeScript");
  assert.equal(cloudPreference("我是一名后端架构师"),"我是一名后端架构师");
  assert.equal(cloudPreference("请称呼我小明"),"请称呼我小明");
});

test("relevance recall surfaces matching older memories beyond the latest 8", async () => {
  await set("new", true, true);
  await call("new", memories, "DELETE");
  const baseTs = Date.now() - 10000;
  await db.query(
    "INSERT INTO chat_memories (id, user_id, content, created_at) VALUES ($1, 'new', $2, $3)",
    ["mem_old_rust", "我偏好使用 Rust 和 Cargo 进行后端开发", baseTs]
  );
  for (let i = 0; i < 12; i++) {
    await db.query(
      "INSERT INTO chat_memories (id, user_id, content, created_at) VALUES ($1, 'new', $2, $3)",
      ["mem_filler_" + i, "我偏好编号" + i + "的排版样式", baseTs + (i + 1) * 10]
    );
  }
  await infer("new", "帮我推荐一个 Rust Cargo 的异步框架");
  const sys = upstream.at(-1).messages[0];
  assert.equal(sys.role, "system");
  assert.match(sys.content, /Rust 和 Cargo/);
});
