import { randomUUID } from "node:crypto";

export function distinctNickname(preferred: string, used: ReadonlySet<string>) {
  let name = preferred;
  for (let n = 2; used.has(name); n++) name = preferred + " · " + n;
  return name;
}

interface Identity { id: string; name: string }
export interface CollaboratorProfile { publisher: string; preferred: string; role: "lead" | "worker"; capabilities: string[]; authority: string }
interface Entry extends Identity { profile: CollaboratorProfile; signature: string; lastRound: number; completed: boolean }
interface Roster { context: string; round: number; entries: Map<string, Entry> }
export interface CollaboratorLease {
  list(publisher: string): Array<{ collaboratorId: string; name: string; requestedName: string; role: string; capabilities: string[] }>;
  acquire(signature: string, profile: CollaboratorProfile, names: ReadonlySet<string>, explicitId?: string): (Identity & { resumed: boolean }) | undefined;
  settle(id: string, completed: boolean): void;
  forget(id: string): void;
}

/** Conversation-local nicknames, not session resurrection. No prompt, transcript,
 * credentials, tool instance or previous approval is retained across turns. */
export class ConversationCollaborators {
  private readonly rosters = new Map<string, Roster>();
  clear(taskId?: string) { if (taskId === undefined) this.rosters.clear(); else this.rosters.delete(taskId); }

  begin(taskId: string, context: string, round: number, active: () => boolean): CollaboratorLease | undefined {
    if (!active()) return undefined;
    let previous = this.rosters.get(taskId);
    if (!previous || previous.context !== context || previous.round >= round) {
      previous = { context, round, entries: new Map() };
    }
    const roster = previous;
    roster.round = round;
    this.rosters.delete(taskId);
    this.rosters.set(taskId, roster);
    if (this.rosters.size > 128) this.rosters.delete(this.rosters.keys().next().value!);
    const valid = () => this.rosters.get(taskId) === roster && roster.round === round && active();
    return {
      list: publisher => !valid() ? [] : [...roster.entries.values()].filter(e =>
        e.completed && e.lastRound < round && e.profile.publisher === publisher)
        .slice(-24).map(e => ({ collaboratorId: e.id, name: e.name, requestedName: e.profile.preferred,
          role: e.profile.role, capabilities: [...e.profile.capabilities] })),
      acquire: (signature, profile, names, explicitId) => {
        if (!valid()) return undefined;
        const match = [...roster.entries.values()].find(e =>
          e.profile.authority === profile.authority && e.completed && e.lastRound < round && !names.has(e.name) &&
          (explicitId ? e.id === explicitId : e.signature === signature));
        if (match) {
          match.signature = signature;
          match.lastRound = round;
          match.completed = false;
          return { id: match.id, name: match.name, resumed: true };
        }
        if (explicitId || roster.entries.size >= 96) return undefined;
        const used = new Set([...names, ...Array.from(roster.entries.values(), e => e.name)]);
        const entry = { id: "collab_" + randomUUID(), name: distinctNickname(profile.preferred, used), profile, signature, lastRound: round, completed: false };
        roster.entries.set(entry.id, entry);
        return { id: entry.id, name: entry.name, resumed: false };
      },
      settle: (id, completed) => {
        const entry = valid() && roster.entries.get(id);
        if (entry && entry.lastRound === round) entry.completed = completed;
      },
      forget: id => { if (valid()) roster.entries.delete(id); }
    };
  }
}
