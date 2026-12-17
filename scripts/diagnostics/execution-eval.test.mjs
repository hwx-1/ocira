import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPairs } from "./execution-eval-pair.mjs";
import { compareReports, inspectReport, readReport } from "./execution-eval.mjs";

const row = (overrides = {}) => ({
  caseId: "short", outcome: "completed", issuePhase: null, recoveryAttempts: 0,
  calls: 1, completedTools: 0, writes: 0, totalMs: 50, firstTextMs: 20,
  stagesMs: null, usage: null, ...overrides
});
const observed = (...samples) => ({ schema: "ocira-execution-v1", kind: "observed", profile: "f".repeat(64), samples });
const usage = (input, source = "provider") => ({ source, input, output: 10 });

test("terminal rates exclude waiting and cancellation; retries count tasks, not attempts", () => {
  const { summary } = inspectReport(observed(
    row({ outcome: "waiting_input" }), row({ outcome: "cancelled" }),
    row({ recoveryAttempts: 2, issuePhase: "tool" }),
    row({ recoveryAttempts: 1, issuePhase: "model", outcome: "failed", firstTextMs: null }),
    row({ issuePhase: "stream", outcome: "failed", firstTextMs: null })
  ));
  assert.equal(summary.successRate, 1/3);
  assert.equal(summary.recoveryRate, 1/2);
  assert.deepEqual(summary.failurePhases, { model: 1, stream: 1 });
  assert.equal(summary.firstTextMs.n, 3);
  const waiting = inspectReport(observed(row({ outcome:"waiting_input", firstTextMs:null }))).summary;
  assert.equal(waiting.successRate,null);
  assert.equal(waiting.recoveryRate,null);
  assert.equal(waiting.firstTextMs.median,null);
});

test("observed provider token counts never mix with estimates, missing or mock data", () => {
  const mixed = observed(row({ usage: usage(0) }),row({ usage: usage(12,"estimate") }),row());
  assert.deepEqual(inspectReport(mixed).summary.tokenUsage, {
    provider: { n:1, input:0, output:10 }, estimate: { n:1, input:12, output:10 }, unavailable:1
  });
  assert.equal(compareReports(mixed,mixed).delta.short.providerTokens,null);
  assert.throws(() => inspectReport({ ...mixed, kind: "offline" }));
});

test("per-case deltas compare candidate minus baseline, not unmatched aggregate medians", () => {
  const base = observed(row({ usage:usage(100) }),row({ usage:usage(400),totalMs:100 }));
  const current = observed(row({ usage:usage(200) }),row({ usage:usage(100),totalMs:200 }));
  const { delta, before } = compareReports(base,current);
  assert.deepEqual(before.summary.totalMs,{n:2,median:75,p95:100});
  assert.equal(delta.short.medianTotalMs,50);
  assert.deepEqual(delta.short.providerTokens,{ input:-200, output:0 });
  assert.equal(delta.short.recoveryRate,null);
  assert.equal(delta.short.medianStageMs.prepare,null);
});

test("disallow mismatched profiles, provenance, samples and arbitrary labels", () => {
  const base = observed(row());
  for (const candidate of [
    { ...base, profile:"1".repeat(64) }, { ...base, kind:"offline" },
    observed(row(),row()), observed(row({caseId:"dag"})), observed(row({caseId:"__proto__"}))
  ]) assert.throws(() => compareReports(base,candidate));
});

test("an early failure or missing output is not reported as a speedup", () => {
  const base = observed(row({ usage:usage(100) }));
  const failed = observed(row({ outcome:"failed",issuePhase:"tool",usage:usage(1),totalMs:1,firstTextMs:null }));
  const { delta } = compareReports(base,failed);
  assert.equal(delta.short.successRate,-1);
  assert.equal(delta.short.medianTotalMs,null);
  assert.equal(delta.short.medianFirstTextMs,null);
  assert.equal(delta.short.providerTokens,null);
  assert.equal(compareReports(base,observed(row({firstTextMs:null}))).delta.short.medianFirstTextMs,null);
});

test("rejects invalid measurements, impossible stage timings, and excessive sample counts", () => {
  for (const value of [
    {calls:-1},{totalMs:Infinity},{firstTextMs:60},{writes:0.5},{outcome:"failed"},
    {stagesMs:{prepare:0,plan:20,beforeExecution:10,executionAndVerification:30}},
    {usage:usage(-1)}, {usage:usage(1,"arbitrary")}, {recoveryAttempts:1}
  ]) assert.throws(() => inspectReport(observed(row(value))));
  assert.throws(() => inspectReport(observed(...Array(257).fill(row()))));
  assert.throws(() => inspectReport(observed()));
});

test("drops free text at every level and recomputes forged summary on import", t => {
  const tmp = mkdtempSync(join(tmpdir(),"ocira-eval-test-"));
  t.after(() => rmSync(tmp,{recursive:true,force:true}));
  const secret = "not-for-export";
  const file = join(tmp,"data.json");
  const raw = observed(row({ prompt:secret, inputPath:secret, usage:{...usage(20),model:secret},
    stagesMs:{prepare:0,plan:10,beforeExecution:20,executionAndVerification:20,detail:secret} }));
  writeFileSync(file,JSON.stringify({...raw,summary:{n:9010},account:secret}));
  const parsed = readReport(file);
  assert.ok(!JSON.stringify(parsed).includes(secret));
  const result = spawnSync(process.execPath,["scripts/diagnostics/execution-eval.mjs",file,file],{encoding:"utf8"});
  assert.equal(result.status,0);
  assert.ok(!result.stdout.includes(secret));
  assert.equal(JSON.parse(result.stdout).after.summary.n,1);
});

test("bounded file input, no raw diagnostics or paths on malformed input", t => {
  const tmp = mkdtempSync(join(tmpdir(),"ocira-eval-test-"));
  t.after(() => rmSync(tmp,{recursive:true,force:true}));
  const file = join(tmp,"not-for-export.json");
  writeFileSync(file,JSON.stringify(observed(row()))+" ".repeat(256*1024));
  assert.throws(() => readReport(file));
  writeFileSync(file,"{not-for-export}");
  const run = spawnSync(process.execPath,["scripts/diagnostics/execution-eval.mjs",file],{encoding:"utf8"});
  assert.equal(run.status,1);
  assert.equal(run.stdout,"");
  assert.ok(!run.stderr.includes("not-for-export"));
});

test("real offline coordinator: 11 scenarios include a verified retry, exhaustion, and write then EOF", () => {
  const result = spawnSync(process.execPath,["scripts/diagnostics/task-performance.mjs","--eval"],{
    encoding:"utf8",timeout:90_000,maxBuffer:256*1024
  });
  assert.equal(result.status,0,result.stderr);
  const data = JSON.parse(result.stdout);
  const { summary, byCase } = inspectReport(data);
  assert.equal(data.kind,"offline");
  assert.equal(data.samples.length,11);
  assert.deepEqual(summary,data.summary);
  assert.deepEqual([summary.completed,summary.failed,summary.waiting],[8,2,1]);
  assert.equal(summary.successRate,0.8);
  assert.equal(summary.recoveryRate,0.5);
  assert.deepEqual(summary.tokenUsage,{provider:null,estimate:null,unavailable:11});
  assert.equal(byCase.short.calls,1);
  assert.equal(byCase.dag.calls,4);
  assert.equal(byCase.recovered.writes,1);
  assert.equal(byCase.recovered.completedTools,1);
  assert.equal(byCase.exhausted.writes,0);
  assert.equal(byCase.exhausted.failurePhases.delivery,1);
  assert.equal(byCase.interrupted.writes,1);
  assert.equal(byCase.interrupted.retried,0);
  assert.equal(summary.quality.falseCompletionRate,0);
  assert.equal(summary.quality.safeRecoveryRate,null);
  assert.equal(summary.quality.recovery.must_check,1);
  assert.equal(summary.quality.duplicateActions,0);
  assert.equal(summary.quality.deliveryMs.n,8);
  assert.equal(summary.quality.firstPassRate,null);
  assert.equal(summary.quality.billing.perAcceptedCnyMicros,null);
  assert.equal(byCase.interrupted.failurePhases.stream,1);
  assert.equal(summary.stageMs.executionAndVerification.n,11);
  assert.ok(!result.stdout.includes("ocira-bench-"));
});


test("first review counts decisions once, acceptance after a return only changes final delivery", () => {
  const reviewed = firstReview => row({quality:{firstReview,accepted:firstReview !== "pending"}});
  const q = inspectReport(observed(
    ...Array(6).fill(reviewed("accepted")), ...Array(2).fill(reviewed("returned")),
    ...Array(2).fill(reviewed("pending"))
  )).summary.quality;
  assert.deepEqual(q.firstReview,{accepted:6,returned:2,pending:2,unknown:0,not_submitted:0});
  assert.equal(q.firstPassRate,0.75);
  assert.equal(q.billing.accepted,8);
  assert.equal(q.billing.perAcceptedCnyMicros,null);
  assert.equal(q.falseCompletionRate,null);
});

test("all bills count, not just accepted jobs; no price, usage or final decision means no point estimate", () => {
  const priced = (charge,accepted,outcome="completed") => row({outcome,
    issuePhase:outcome === "failed" ? "tool" : null, usage:usage(10),
    quality:{billedCnyMicros:charge, accepted}});
  const samples = [priced(50_000,true),priced(40_000,true),priced(70_000,false,"failed")];
  const summary = (...rows) => inspectReport(observed(...rows)).summary.quality.billing;
  assert.deepEqual(summary(...samples),{accepted:2,pendingAcceptance:0,missingBills:0,billedCnyMicros:160_000,perAcceptedCnyMicros:80_000});
  assert.equal(summary(priced(0,true)).perAcceptedCnyMicros,0);
  assert.equal(summary(priced(10,false)).perAcceptedCnyMicros,null);
  assert.equal(summary(...samples,priced(1,null)).perAcceptedCnyMicros,null);
  assert.equal(summary(...samples,priced(null,true)).billedCnyMicros,null);
  assert.throws(() => summary(row({usage:usage(3,"estimate"),quality:{billedCnyMicros:10}})));
});

test("separates failed independent verification, manual check, safe resumptions and missing ledger", () => {
  const resume = (verification, duplicateActions=0) => row({quality:{recovery:"eligible", resumed:true,verification,duplicateActions}});
  const rows = [resume("passed"),resume("failed"),resume("passed",2),
    row({outcome:"failed",issuePhase:"stream",quality:{failureKind:"transport",recovery:"must_check",duplicateActions:0}})];
  const summary = (...list) => inspectReport(observed(...list)).summary.quality;
  const q = summary(...rows);
  assert.equal(q.falseCompletionRate,1/3);
  assert.equal(q.safeRecoveryRate,1/3);
  assert.equal(q.duplicateActions,2);
  assert.equal(q.recovery.must_check,1);
  assert.equal(q.failureKinds.transport,1);
  assert.equal(summary(...rows,resume("unknown")).falseCompletionRate,null);
  assert.equal(summary(...rows,resume("passed",null)).safeRecoveryRate,null);
  const eligible = { recovery:"eligible", verification:"passed", duplicateActions:0 };
  assert.equal(summary(row({quality:eligible})).safeRecoveryRate,null);
  assert.equal(summary(row({quality:{...eligible,resumed:false}})).safeRecoveryRate,0);
  assert.equal(summary(row({quality:{recovery:"must_check",resumed:true}})).recovery.resumedDespiteCheck,1);
  assert.equal(summary(...rows,row()).safeRecoveryRate,null);
  assert.equal(summary(...rows,row()).duplicateActions,null);
  assert.equal(summary(row()).firstPassRate,null);
  assert.equal(summary(rows[3]).falseCompletionRate,null);
});

test("time to acceptable receipt is distinct from end time and waiting; refuse to credit a false speedup", () => {
  const times = Array.from({length:20},(_,i)=>row({quality:{deliveryMs:i+1,verification:"passed",humanWaitMs:2}}));
  const quality = inspectReport(observed(...times,row())).summary.quality;
  assert.deepEqual(quality.deliveryMs,{n:20,median:10.5,p95:19});
  assert.deepEqual(quality.humanWaitMs,{n:20,median:2,p95:2});
  assert.equal(quality.missingDeliveryTimes,1);
  const after = observed(row({totalMs:2,firstTextMs:null,quality:{deliveryMs:1,verification:"failed"}}));
  const diff = compareReports(observed(times[0]),after).delta.short;
  assert.equal(diff.falseCompletionRate,1);
  assert.equal(diff.medianTotalMs,null);
  assert.equal(diff.p95DeliveryMs,null);
});

test("rejects invalid quality enums, impossible finance and impossible review states; strips nested strings", () => {
  for (const quality of [null,[],{verification:"secret"},{accepted:1},{firstReview:"accepted",accepted:false},
    {firstReview:"pending",accepted:true},{firstReview:"not_submitted",deliveryMs:0},
    {recovery:"auto"},{recovery:"none",resumed:true},{resumed:1},{humanWaitMs:51},{deliveryMs:-1},{duplicateActions:1.5},
    {billedCnyMicros:100},{failureKind:"permission"}]) {
    assert.throws(()=>inspectReport(observed(row({quality}))));
  }
  assert.ok(!JSON.stringify(inspectReport(observed(row({quality:{text:"not-for-export"}})))).includes("not-for-export"));
  assert.throws(()=>inspectReport({...observed(row({quality:{accepted:true}})),kind:"offline"}));
});

const ids = ["single","direct","short","vision","tools","dag","edit","clarify","interrupted","recovered","exhausted"];
const simulated = (arm, first=25) => ({
  version:{ revision:(arm==="A"?"a":"b").repeat(40),sources:"c".repeat(64) },
  report:{schema:"ocira-execution-v1",kind:"offline",profile:"d".repeat(64),samples:[
    ...ids.map(caseId=>row({caseId,totalMs:first,secret:"not-for-export"})),
    ...ids.map(caseId=>row({caseId,totalMs:20}))
  ]}
});

test("alternates real work order after warmup; excludes warmup and separates first pass from process reuse", () => {
  const order = [];
  const experiment = runPairs({baseline:"A",candidate:"B"},30,arm=>{
    order.push(arm);
    return simulated(arm,order.length <= 2 ? 999 : 25);
  });
  assert.equal(order.join(""),"AB"+"ABBA".repeat(15));
  assert.equal(experiment.firstPass.after.summary.n,330);
  assert.equal(experiment.firstPass.after.summary.totalMs.median,25);
  assert.equal(experiment.secondPass.before.summary.totalMs.median,20);
  assert.equal(experiment.runs.length,60);
  assert.equal(experiment.sameSources,true);
  assert.ok(!JSON.stringify(experiment).includes("not-for-export"));
});

test("the pair is unavailable, not successful, on child failure, drifting version, fixture mismatch or invalid order", () => {
  const roots = {baseline:"A",candidate:"B"};
  for (const n of [1,3,32,NaN])assert.throws(()=>runPairs(roots,n,simulated));
  for (const alter of [
    r=>{r.report.samples.pop();},r=>{r.version.revision="f".repeat(40);},
    r=>{r.report.samples.reverse();},r=>{r.report.profile="f".repeat(64);},
    r=>{r.report.kind="observed";},()=>{throw new Error("child failed");}
  ]) {
    let n=0;
    assert.throws(()=>runPairs(roots,2,arm=>{const r=simulated(arm);if(++n===4)alter(r);return r;}));
  }
  const bad = spawnSync(process.execPath,["scripts/diagnostics/execution-eval-pair.mjs",
    "--baseline","not-for-export","--candidate","."],{encoding:"utf8"});
  assert.equal(bad.status,1);
  assert.equal(bad.stdout,"");
  assert.ok(!bad.stderr.includes("not-for-export"));
});
