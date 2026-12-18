import { describe, expect, it } from "vitest";
import { ConversationCollaborators, distinctNickname } from "./conversation-collaborators.js";
import { EphemeralAgentSwarm, type EphemeralSwarmOptions } from "./ephemeral-swarm.js";

const role = { name: "视觉审查", role: "worker" as const, systemPrompt: "检查布局", capabilities: ["read" as const] };
const store = () => new ConversationCollaborators();
const bootstrap = (roster: ConversationCollaborators, round: number, scope = "owner/project/model", taskId = "chat",
  run: EphemeralSwarmOptions["runSubagent"] = async () => "checked", active: () => boolean = () => true) => {
  const swarm = new EphemeralAgentSwarm({ taskId, round, collaborators: roster.begin(taskId, scope, round, active),
    broadcast() {}, resolveScopedTools: () => ({}), runSubagent: run });
  const parent = round === 1 ? "step_1" : "r" + round + "_step_1";
  const ctx = { parentAgentId: parent, parentDepth: 0 };
  const tools = swarm.createToolsForAgent({ agentId: parent, depth: 0, canDelegate: true });
  return { swarm, ctx, parent, tools };
};
async function complete(b: ReturnType<typeof bootstrap>, agentId: string, instruction = "检查导航") {
  const t = b.swarm.publishTask({ publisherAgentId: b.parent, title: instruction, instruction, assigneeAgentId: agentId });
  const result = await b.swarm.waitTasks({ publisherAgentId: b.parent, taskIds: [t.id] });
  expect(result.tasks[0].status).toBe("completed");
  return t.id;
}
const call = { toolCallId: "call", messages: [] };
describe("conversation-scoped collaborators", () => {
  it("names concurrent actors distinctly but routes a new board task to the same completed actor", async () => {
    const b = bootstrap(store(), 1);
    const a = b.swarm.createAgent({ ...role, ...b.ctx });
    const parallel = b.swarm.createAgent({ ...role, ...b.ctx });
    expect(parallel.name).toBe("视觉审查 · 2");
    const first = await complete(b, a.id);
    const reused = b.swarm.createAgent({ ...role, ...b.ctx });
    expect(reused.id).toBe(a.id);
    const next = await complete(b, reused.id);
    expect(next).not.toBe(first);
    expect(b.swarm.createdCount).toBe(2);
    expect(distinctNickname("X", new Set(["X", "X · 2", "X · 3"]))).toBe("X · 4");
  });

  it("discovers a completed identity next turn, publishes to its new runtime ID, and carries no previous transcript or permissions", async () => {
    const roster = store();
    const b = bootstrap(roster, 1);
    const a = b.swarm.createAgent({ ...role, ...b.ctx });
    await complete(b, a.id, "私人旧任务");
    b.swarm.destroyAll();
    const inputs: string[] = [];
    const c = bootstrap(roster, 2, undefined, undefined, async i => {
      inputs.push([i.upstreamContext, i.agent.systemPrompt, i.boardTask.instruction].join("|")); return "ok";
    });
    const board = await c.tools["agent.boardStatus"]!.execute!({}, call);
    expect(board.previousCollaborators).toEqual([{ collaboratorId: a.collaboratorId, name: a.name, requestedName: role.name, role: role.role, capabilities: role.capabilities }]);
    expect(JSON.stringify(board)).not.toContain("私人旧任务");
    expect(() => c.swarm.createAgent({ ...role, ...c.ctx, capabilities: ["code"], reuseCollaboratorId: a.collaboratorId })).toThrow();
    expect(() => c.swarm.createAgent({ ...role, ...c.ctx, systemToolCeiling: new Set(), reuseCollaboratorId: a.collaboratorId })).toThrow();
    const next = c.swarm.createAgent({ ...role, ...c.ctx, systemPrompt: "检查间距", reuseCollaboratorId: a.collaboratorId });
    expect(next.collaboratorId).toBe(a.collaboratorId);
    expect(next.name).toBe(a.name);
    expect(next.id).not.toBe(a.id);
    expect(() => c.swarm.publishTask({ title: "新任务", instruction: "新任务", publisherAgentId: c.parent, assigneeAgentId: a.id })).toThrow();
    await complete(c, next.id, "新任务");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toContain("新任务");
    expect(inputs[0]).not.toContain("私人旧任务");
    c.swarm.destroyAll();
    const d = bootstrap(roster, 3);
    const auto = d.swarm.createAgent({ ...role, ...d.ctx, systemPrompt: "检查间距" });
    expect(auto.collaboratorId).toBe(a.collaboratorId);
  });

  it("never acquires another parent's, tenant's, conversation's, or rewound/deleted identity", async () => {
    for (const kind of ["parent", "scope", "chat", "rewind", "delete", "revoked", "explicitRelease", "failed", "neverRan"]) {
      const roster = store();
      let active = true;
      const b = bootstrap(roster, 1, undefined, undefined, async () => { if (kind === "failed") throw Error("failed"); return "ok"; }, () => active);
      const a = b.swarm.createAgent({ ...role, ...b.ctx });
      if (kind === "failed") {
        const t = b.swarm.publishTask({ publisherAgentId: b.parent, title: "test", instruction: "test", assigneeAgentId: a.id });
        expect((await b.swarm.waitTasks({ publisherAgentId: b.parent, taskIds: [t.id] })).tasks[0].status).toBe("failed");
      } else if (kind !== "neverRan") await complete(b, a.id);
      if (kind === "explicitRelease") b.swarm.destroyAgent(a.id);
      b.swarm.destroyAll();
      if (kind === "delete") roster.clear("chat");
      const c = bootstrap(roster, kind === "rewind" ? 1 : 2, kind === "scope" ? "other" : undefined,
        kind === "chat" ? "other" : undefined, undefined, () => active);
      if (kind === "revoked") active = false;
      expect(() => c.swarm.createAgent({ ...role, ...c.ctx, parentAgentId: kind === "parent" ? "r2_step_2" : c.parent,
        reuseCollaboratorId: a.collaboratorId }), kind).toThrow();
    }
  });

  it("does not reacquire a worker reserved for a dependency-blocked task", async () => {
    let unblock!: () => void;
    const barrier = new Promise<void>(resolve => { unblock = resolve; });
    const b = bootstrap(store(), 1, undefined, undefined, async ({ boardTask }) => {
      if (boardTask.title === "gate") await barrier;
      return "ok";
    });
    const a = b.swarm.createAgent({ ...role, ...b.ctx });
    const gateWorker = b.swarm.createAgent({ ...role, name: "gate", ...b.ctx });
    await complete(b, a.id);
    const gate = b.swarm.publishTask({ title: "gate", instruction: "gate", publisherAgentId: b.parent, assigneeAgentId: gateWorker.id });
    const reserved = b.swarm.publishTask({ title: "queued", instruction: "queued", publisherAgentId: b.parent, assigneeAgentId: a.id, dependsOn: [gate.id] });
    expect(reserved.status).toBe("open");
    expect(() => b.swarm.createAgent({ ...role, ...b.ctx, reuseCollaboratorId: a.collaboratorId })).toThrow();
    expect(b.swarm.createAgent({ ...role, ...b.ctx }).id).not.toBe(a.id);
    unblock();
    await b.swarm.waitTasks({ publisherAgentId: b.parent });
  });
});
