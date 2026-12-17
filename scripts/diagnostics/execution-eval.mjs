// Only allow-listed numbers and enums leave this process. Imported report summaries are never trusted.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { qualityEvidence, qualitySummary } from "./execution-eval-quality.mjs";

const schema = "ocira-execution-v1";
const cases = ["single", "direct", "short", "vision", "tools", "dag", "edit", "clarify", "interrupted", "recovered", "exhausted"];
const phases = ["prepare", "plan", "model", "stream", "tool", "verify", "delivery", "unknown"];
const stages = ["prepare", "plan", "beforeExecution", "executionAndVerification"];
const maxBytes = 256 * 1024;
const maxSamples = 256;
const maxTime = 86_400_000;
const isObject = x => x !== null && typeof x === "object" && !Array.isArray(x);
const integer = (x, bound) => Number.isSafeInteger(x) && x >= 0 && x <= bound;

function check(condition) {
  if (!condition) throw new Error("Invalid execution report");
}

function sample(row, kind) {
  check(isObject(row));
  const { caseId, outcome, issuePhase, recoveryAttempts, calls, completedTools, writes, totalMs, firstTextMs, stagesMs, usage } = row;
  check(cases.includes(caseId) && ["completed", "failed", "waiting_input", "cancelled"].includes(outcome));
  check(issuePhase === null || phases.includes(issuePhase));
  check([recoveryAttempts, calls, completedTools, writes].every(n => integer(n, 100_000)));
  check((outcome !== "failed" && !recoveryAttempts) || issuePhase !== null);
  check(integer(totalMs, maxTime) && (firstTextMs === null || integer(firstTextMs, totalMs)));
  let timing = null;
  if (stagesMs !== null) {
    check(isObject(stagesMs) && stages.every(s => integer(stagesMs[s], totalMs)));
    check(stages.reduce((sum, s) => sum + stagesMs[s], 0) === totalMs);
    timing = Object.fromEntries(stages.map(s => [s, stagesMs[s]]));
  }
  let tokens = null;
  if (usage !== null) {
    check(kind === "observed" && isObject(usage));
    const { source, input, output } = usage;
    check(["provider", "estimate"].includes(source) && integer(input, 1e9) && integer(output, 1e9));
    tokens = { source, input, output };
  }
  return { caseId, outcome, issuePhase, recoveryAttempts, calls, completedTools, writes,
    totalMs, firstTextMs, stagesMs: timing, usage: tokens, quality: qualityEvidence(row, kind) };
}

function normalize(data) {
  check(isObject(data) && data.schema === schema);
  const { kind, profile, samples } = data;
  check(["offline", "observed"].includes(kind) && typeof profile === "string" && /^[a-f0-9]{64}$/.test(profile));
  check(Array.isArray(samples) && samples.length > 0 && samples.length <= maxSamples);
  return { schema, kind, profile, samples: samples.map(s => sample(s, kind)) };
}

function distribution(numbers) {
  const sorted = numbers.filter(n => n !== null).sort((a,b) => a - b);
  const n = sorted.length;
  return { n, median: n ? (sorted[Math.floor((n-1)/2)] + sorted[Math.floor(n/2)]) / 2 : null,
    p95: n ? sorted[Math.ceil(0.95*n)-1] : null };
}

function summarize(rows) {
  const count = outcome => rows.filter(r => r.outcome === outcome).length;
  const sum = field => rows.reduce((n,r) => n + r[field], 0);
  const completed = count("completed"), failed = count("failed");
  const retried = rows.filter(r => r.recoveryAttempts > 0);
  const recovered = retried.filter(r => r.outcome === "completed").length;
  const failures = rows.filter(r => r.outcome === "failed");
  const tokens = source => {
    const subset = rows.filter(r => r.usage?.source === source);
    if (!subset.length) return null;
    return { n: subset.length, input: subset.reduce((n,r) => n + r.usage.input, 0),
      output: subset.reduce((n,r) => n + r.usage.output, 0) };
  };
  return {
    quality: qualitySummary(rows, distribution),
    n: rows.length, completed, failed, waiting: count("waiting_input"), cancelled: count("cancelled"),
    successRate: completed + failed ? completed / (completed + failed) : null,
    retried: retried.length, recovered, recoveryRate: retried.length ? recovered / retried.length : null,
    failurePhases: Object.fromEntries(phases.filter(p => failures.some(r => r.issuePhase === p))
      .map(p => [p, failures.filter(r => r.issuePhase === p).length])),
    calls: sum("calls"), completedTools: sum("completedTools"), writes: sum("writes"),
    totalMs: distribution(rows.map(r => r.totalMs)), firstTextMs: distribution(rows.map(r => r.firstTextMs)),
    stageMs: Object.fromEntries(stages.map(s => [s, distribution(rows.map(r => r.stagesMs?.[s] ?? null))])),
    tokenUsage: { provider: tokens("provider"), estimate: tokens("estimate"), unavailable: rows.filter(r => !r.usage).length }
  };
}

export function fixtureReport(samples, fixtureSource) {
  // Changing prompts, mock delays, routing, fixture files or platform invalidates a prior baseline.
  const profile = createHash("sha256").update(JSON.stringify([process.platform, process.arch, process.versions.node,
    fixtureSource.replaceAll("\r\n", "\n")])).digest("hex");
  const report = normalize({ schema, kind: "offline", profile, samples });
  const perCase = samples.length / cases.length;
  check(cases.every(id => samples.filter(row => row.caseId === id).length === perCase));
  return { ...report, summary: summarize(report.samples) };
}

function stats({kind, samples}) {
  const byCase = {};
  for (const id of cases) {
    const subset = samples.filter(r => r.caseId === id);
    if (subset.length) byCase[id] = summarize(subset);
  }
  return { kind, summary: summarize(samples), byCase };
}

export const inspectReport = raw => stats(normalize(raw));

function difference(a, b) {
  const subtract = (x, y) => x === null || y === null ? null : y - x;
  const sameOutcomes = ["completed", "failed", "waiting", "cancelled"].every(k => a[k] === b[k]);
  // Do not reward earlier failure or a missing first-text event as an improvement.
  const before = a.tokenUsage.provider, after = b.tokenUsage.provider;
  const qa = a.quality, qb = b.quality;
  const sameChecks = JSON.stringify(qa.verification) === JSON.stringify(qb.verification) &&
    qa.duplicateActions === qb.duplicateActions;
  const comparable = sameOutcomes && sameChecks && a.completed > 0;
  const medianDelta = (x,y) => comparable && x.n === a.n && y.n === b.n ? y.median - x.median : null;
  return {
    falseCompletionRate: subtract(qa.falseCompletionRate, qb.falseCompletionRate),
    firstPassRate: subtract(qa.firstPassRate, qb.firstPassRate),
    safeRecoveryRate: subtract(qa.safeRecoveryRate, qb.safeRecoveryRate),
    duplicateActions: subtract(qa.duplicateActions, qb.duplicateActions),
    perAcceptedCnyMicros: subtract(qa.billing.perAcceptedCnyMicros, qb.billing.perAcceptedCnyMicros),
    p95DeliveryMs: comparable && qa.deliveryMs.n === a.n && qb.deliveryMs.n === b.n
      ? qb.deliveryMs.p95 - qa.deliveryMs.p95 : null,
    successRate: subtract(a.successRate,b.successRate), recoveryRate: subtract(a.recoveryRate,b.recoveryRate),
    calls: b.calls-a.calls, completedTools: b.completedTools-a.completedTools,
    medianTotalMs: medianDelta(a.totalMs,b.totalMs), medianFirstTextMs: medianDelta(a.firstTextMs,b.firstTextMs),
    medianStageMs: Object.fromEntries(stages.map(s => [s,medianDelta(a.stageMs[s],b.stageMs[s])])),
    providerTokens: comparable && before?.n === a.n && after?.n === b.n
      ? { input: after.input - before.input, output: after.output - before.output } : null
  };
}

export function compareReports(base, current) {
  return compareValidated(normalize(base), normalize(current));
}

function compareValidated(a, b) {
  const before = stats(a), after = stats(b);
  if (a.kind !== b.kind || a.profile !== b.profile ||
      cases.some(id => before.byCase[id]?.n !== after.byCase[id]?.n)) {
    throw new Error("Incompatible profiles or case counts");
  }
  const delta = Object.fromEntries(Object.keys(before.byCase).map(id =>
    [id, difference(before.byCase[id],after.byCase[id])]));
  return { before, after, delta };
}

/** A paired worker produces two identical passes in a new process, never an observed production run. */
export function fixturePasses(data) {
  const { kind, profile, samples } = normalize(data);
  check(kind === "offline" && samples.length === 2 * cases.length);
  check(samples.every((r, i) => r.caseId === cases[i % cases.length]));
  return { profile, firstPass: samples.slice(0, cases.length), secondPass: samples.slice(cases.length) };
}

/** Bounded batches allow 30 pairs without increasing the single-file import limit. */
export function compareFixturePasses(arms, pass) {
  check(["firstPass", "secondPass"].includes(pass) && Array.isArray(arms) && arms.length > 0 && arms.length <= 30);
  const combine = role => {
    const reports = arms.map(pair => fixturePasses(pair[role]));
    const profile = reports[0].profile;
    check(reports.every(r => r.profile === profile));
    return { kind: "offline", profile, samples: reports.flatMap(r => r[pass]) };
  };
  return compareValidated(combine("baseline"), combine("candidate"));
}

export function readReport(file) {
  // The byte bound applies even if the file grows after fstat. Do not wait on a FIFO.
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.size > 0 && stat.size <= maxBytes);
    const buffer = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const n = readSync(fd, buffer, size, buffer.length - size);
      if (!n) break;
      size += n;
    }
    check(size === stat.size);
    return normalize(JSON.parse(buffer.toString("utf8",0,size)));
  } finally { closeSync(fd); }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    check(args.length === 1 || args.length === 2);
    const [base,current] = args.map(readReport);
    console.log(JSON.stringify(current ? compareReports(base,current) : inspectReport(base)));
  } catch {
    // Native JSON/fs exceptions can include content or absolute paths.
    console.error("需要 1 或 2 份有效的评测 JSON（≤256 KiB）；对比要求来源、环境指纹和每场景样本数一致。");
    process.exitCode = 1;
  }
}
