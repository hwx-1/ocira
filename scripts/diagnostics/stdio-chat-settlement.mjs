import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
// Offline regression against an already compiled Linux daemon, no model credentials.
const binary = process.argv[2];
if (!binary) throw new Error("Usage: node scripts/diagnostics/stdio-chat-settlement.mjs /path/to/compiled-daemon");
const home = await mkdtemp(path.join(os.tmpdir(),'speed-reply-smoke-'));
const bin = path.join(home,'codex');
await writeFile(bin,`#!/usr/bin/env node
require('node:fs').readFileSync(0,'utf8');
const write = (v) => console.log(JSON.stringify(v));
write({type:'thread.started',thread_id:'reply_fixture'});
write({type:'item.completed',item:{type:'agent_message',text:'<think>private-marker</think>最终回复：**保留正文与格式**。'}});
write({type:'turn.completed',usage:{input_tokens:8,output_tokens:10}});
`,{mode:0o700});
const proc = spawn(binary,[],{env:{PATH:process.env.PATH,HOME:home,MYAGENT_HOME:home,BOT_WEBHOOK_ENABLED:'0',MYAGENT_TRANSPORT:'stdio',TASK_QUEUE_AUTO:'0'}});
proc.stderr.setEncoding('utf8');
proc.stderr.on('data',text=>process.stderr.write(text));
const lines = createInterface({input:proc.stdout})[Symbol.asyncIterator]();
async function read() {
 const line=await lines.next();
 if(line.done) throw new Error('daemon exited');
 return JSON.parse(line.value);
}
let id=0;
async function rpc(method,params) {
 const requestId=++id;
 proc.stdin.write(JSON.stringify({jsonrpc:'2.0',id:requestId,method,params})+'\n');
 for(;;) {const result=await read(); if(result.id!==requestId) continue;
 if(result.error) throw new Error(JSON.stringify(result.error)); return result.result;}
}
async function chat(sessionId,content,fast) {
 const {chatId}=await rpc('chat.send',{sessionId, preferredModelId:'local-codex',strict:true,
   requestId:'turn-'+id,committedTurnV1:fast,messages:[{role:'user',content}]});
 let body='';
 for(;;) {const {params:event}=await read(); if(event?.chatId!==chatId) continue;
 assert.ok(!JSON.stringify(event).includes('private-marker'));
 if(event.type==='chat.delta') body+=event.delta;
 if(event.type==='chat.error') throw new Error(JSON.stringify(event));
 if(event.type==='chat.done') return {event,body};}
}
try {
 await rpc('local.importAgent',{kind:'codex',binPath:bin,model:'default'});
 const normal=await chat(undefined,'首轮正文',true);
 const {messages}=await rpc('chat.history',{sessionId:normal.event.sessionId});
 assert.equal(normal.event.committedTurn.user.content,'首轮正文');
 assert.equal(normal.event.committedTurn.assistant.content,normal.body);
 assert.deepEqual(normal.event.committedTurn.assistant, Object.fromEntries(Object.entries(messages[1]).filter(([key])=>key!=='artifacts')));
 const legacy=await chat(normal.event.sessionId,'旧桌面兼容分支',false);
 assert.equal(legacy.event.committedTurn,undefined);
 const large=await chat(normal.event.sessionId,'大'.repeat(32769),true);
 assert.equal(large.event.committedTurn,undefined);
 console.log('PASS packaged daemon + bun:sqlite: committed text, same persisted IDs and body, legacy and large history fallbacks');
} finally {
 proc.stdin.end();
 const exit=await new Promise(resolve=>proc.once('exit',resolve));
 await rm(home,{recursive:true,force:true});
 if(exit!==0) process.exitCode=1;
}
