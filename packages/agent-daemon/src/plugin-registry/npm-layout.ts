import path from "node:path";
import { maxSatisfying, valid } from "semver";
import { accepts, requirements, selectVersion, type RegistryDocument, type Requirement } from "./npm-requirements.js";
import type { NodePackage } from "./npm-tree.js";
import type { NpmVersionMetadata as Metadata } from "./npm.js";

interface Placement {
  pkg: NodePackage;
  meta: Metadata;
  directory: string;
  parent?: Placement;
}
type Edge = { from: Placement; need: Requirement; selected: Metadata };
type Sources = {
  signal: AbortSignal;
  maxPackages: number;
  document: (name: string) => Promise<RegistryDocument>;
  manifest: (meta: Metadata) => Promise<NodePackage>;
};

const slot = (parent: Placement, name: string) => path.join(parent.directory, "node_modules", name);

// Only direct dependants and peers in this environment constrain the slot.
// An incompatible dependency hoisted from deeper in the tree can be nested.
// Tags are pins, alias slots are not package identities.
function intersect(document: RegistryDocument, edges: Edge[]) {
  const { need } = edges[0];
  const candidates = Object.keys(document.versions).filter(version => valid(version) &&
    edges.every(edge => accepts(edge.need, { name: need.name, version }, edge.selected)));
  const version = maxSatisfying(candidates, "*", { includePrerelease: true });
  if (!version) throw new Error(`依赖冲突 ${need.slot}，没有同时满足声明和 peer 约束的版本`);
  return selectVersion(document, need.name, version);
}

/** Resolve actual Node lookup paths before creating any files. A peer may
 * narrow a range selected in an earlier level. Replan its whole dependency
 * closure from immutable manifest data; never overwrite an extracted tree. */
export async function planNodeTree(root: Metadata, directory: string, src: Sources) {
  const first: Placement = { directory, meta: root, pkg: await src.manifest(root) };
  const constraints = new Map<string, Metadata>();
  const resolved = new Map<string, Promise<Metadata>>();
  function resolve(need: Requirement) {
    const key = JSON.stringify([need.name, need.range]);
    if (!resolved.has(key)) {
      resolved.set(key, src.document(need.name).then(doc => selectVersion(doc, need.name, need.range)));
    }
    return resolved.get(key)!;
  }

  plan: for (let pass = 0; pass < 16; pass++) {
    const placed = new Map<string, Placement>();
    const edges: Edge[] = [];
    let level = [first];
    for (let depth = 0; level.length; depth++) {
      if (depth > 24) throw new Error("npm 依赖嵌套过深");
      const next: Placement[] = [];
      const requests = level.flatMap(owner => requirements(owner.pkg).map(need => ({
        from: need.peer && owner.parent ? owner.parent : owner, need
      })));
      if (requests.length > 2000) throw new Error("npm 依赖声明过多");
      for (let i = 0; i < requests.length; i += 8) {
        src.signal.throwIfAborted();
        const batch = requests.slice(i, i + 8);
        const versions = await Promise.all(batch.map(r => resolve(r.need)));
        const pending = new Map<string, { parent: Placement; meta: Metadata }>();
        for (const [index, { from, need }] of batch.entries()) {
          const selected = versions[index];
          edges.push({ from, need, selected });
          let parent: Placement | undefined = from;
          while (parent) {
            const dest = slot(parent, need.slot);
            const occupied = placed.get(dest)?.meta ?? pending.get(dest)?.meta;
            if (occupied) {
              if (accepts(need, occupied, selected)) { parent = undefined; break; }
              if (parent !== from) { parent = from; break; }
              const mandatory = edges.filter(e => e.from === from && e.need.slot === need.slot);
              const alternative = intersect(await src.document(mandatory[0].need.name), mandatory);
              constraints.set(dest, alternative);
              continue plan;
            }
            if (!parent.parent) break;
            parent = parent.parent;
          }
          if (!parent) continue;
          const hint = constraints.get(slot(parent, need.slot));
          const reuse = hint && accepts(need, hint, selected);
          if (hint && !reuse && parent !== from) parent = from;
          pending.set(slot(parent, need.slot), { parent, meta: reuse ? hint : selected });
        }
        if (placed.size + pending.size > src.maxPackages) throw new Error("npm 依赖数量超限");
        // Wait for all archive readers on cancellation or failure, too.
        const results = await Promise.allSettled([...pending].map(async ([dest, { meta, parent }]) => ({
          directory: dest, meta, parent, pkg: await src.manifest(meta)
        })));
        for (const result of results) {
          if (result.status === "rejected") throw result.reason;
          placed.set(result.value.directory, result.value);
          next.push(result.value);
        }
      }
      level = next;
    }
    // A later, closer ancestor may shadow an earlier choice. Validate every
    // binding against the final filesystem layout, including aliases.
    for (const { from, need, selected } of edges) {
      let found: Placement | undefined;
      for (let at: Placement | undefined = from; at && !found; at = at.parent) found = placed.get(slot(at, need.slot));
      if (!found || !accepts(need, found.pkg, selected)) throw new Error(`依赖解析不一致 ${need.slot}@${need.range}`);
    }
    return [first, ...placed.values()];
  }
  throw new Error("npm 依赖约束未在预算内收敛");
}
