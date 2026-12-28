import { expect, it } from "vitest";
import { registerTaskProjects, type TaskProjectStore } from "./task-projects.js";

function fakeStore(existing: string[] = []) {
  const rows = existing.map((path) => ({ path, name: "old", createdAt: 0 }));
  const store: TaskProjectStore = {
    listProjects: () => rows,
    addProject: (path, name) => { rows.push({ path, name, createdAt: Date.now() }); }
  };
  return { store, rows };
}

it("registers new roots once and broadcasts project.added for each", () => {
  const { store, rows } = fakeStore();
  const events: Record<string, unknown>[] = [];
  registerTaskProjects(["/work/alpha", "/work/beta"], (event) => events.push(event), store);
  expect(rows.map((row) => [row.path, row.name])).toEqual([["/work/alpha", "alpha"], ["/work/beta", "beta"]]);
  expect(events).toEqual([
    { type: "project.added", path: "/work/alpha", name: "alpha" },
    { type: "project.added", path: "/work/beta", name: "beta" }
  ]);
});

it("skips already registered projects without duplicating rows or broadcasts", () => {
  const { store, rows } = fakeStore(["/work/alpha"]);
  const events: Record<string, unknown>[] = [];
  registerTaskProjects(["/work/alpha", "/work/beta"], (event) => events.push(event), store);
  registerTaskProjects(["/work/alpha", "/work/beta"], (event) => events.push(event), store);
  expect(rows.map((row) => row.path)).toEqual(["/work/alpha", "/work/beta"]);
  expect(events).toEqual([{ type: "project.added", path: "/work/beta", name: "beta" }]);
});

it("does nothing when the task has no project root", () => {
  const { store, rows } = fakeStore();
  const events: Record<string, unknown>[] = [];
  registerTaskProjects([], (event) => events.push(event), store);
  expect(rows).toEqual([]);
  expect(events).toEqual([]);
});
