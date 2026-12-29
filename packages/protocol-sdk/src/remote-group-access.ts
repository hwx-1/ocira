// Used directly by mobile clients without pulling in the host settings schema.
// Absence of a capability is a denial, including on old or disconnected hosts.
export const groupCapabilities = {
  read: "remote.groups.read.v1",
  send: "remote.groups.send.v1",
  manage: "remote.groups.manage.v1",
  decide: "remote.groups.decide.v1"
} as const;

export function groupAccess(capabilities: readonly string[]) {
  const read = capabilities.includes(groupCapabilities.read);
  const send = read && capabilities.includes(groupCapabilities.send);
  return { read, send, decide: send && capabilities.includes(groupCapabilities.decide) };
}
