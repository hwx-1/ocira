// Isolated fixture for test:communication. The relay is an in-memory frame
// pipe. The mobile session, host handshake, JSON-RPC dispatcher and events are real.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ClientSession, frameEnvelope, parseFrameEnvelope, setRemoteRandomSource } from "../../mobile-shared/src/remote/e2ee.ts";
import { loadOrCreateHostKey } from "../src/system/remote-e2ee.ts";
import { remoteManager as host } from "../src/system/remote.ts";

export function pairedClient(hub, pairingId = "paired-mobile") {
  const home = process.env.MYAGENT_HOME;
  assert.ok(home && process.env.DAEMON_DB_PATH?.startsWith(home + "/"));
  const hostId = "isolated-desktop";
  host.store.hostId = hostId;
  host.attachHub(hub);
  setRemoteRandomSource(randomBytes);
  const session = ClientSession.create({
    pinnedHostPublicKeyB64: Buffer.from(loadOrCreateHostKey(home).publicKey).toString("base64"),
    transport: "relay", relayHostId: hostId, clientAppVersion: "0.2.97"
  });
  let capabilities, authenticated = false, serial = 0;
  const pending = new Map();
  const events = [];
  const send = bytes => host.handleClientFrame(pairingId, link, JSON.parse(frameEnvelope(bytes)));
  const link = { protocol: 2, ws: { readyState: 1, send(payload) {
    const frame = JSON.parse(payload);
    if (frame.type === "e2ee_ready") {
      const ready = session.acceptReady(frame);
      assert.equal(ready.ok, true);
      capabilities = ready.capabilities;
      return send(session.sealAuth(pairingId));
    }
    const plaintext = session.open(parseFrameEnvelope(frame));
    assert.ok(plaintext);
    if (!authenticated) {
      authenticated = session.acceptAuthenticated(plaintext);
      return;
    }
    const message = JSON.parse(Buffer.from(plaintext).toString());
    if (message.method === "daemon.event") events.push(message.params);
    else pending.get(message.id)?.(message);
  } } };
  host.handleControlFrame(pairingId, link, { sys: "peer", online: true });
  host.handleClientFrame(pairingId, link, session.hello);
  assert.ok(authenticated && link.attached);
  function request(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => reject(new Error("No response " + method)), 15000);
      pending.set(id, frame => {
        clearTimeout(timer);
        pending.delete(id);
        if (frame.error) reject(Object.assign(new Error(frame.error.message), frame.error));
        else resolve(frame.result);
      });
      send(session.seal(Buffer.from(JSON.stringify({ jsonrpc: "2.0", method, params, id }))));
    });
  }
  const close = () => host.handleControlFrame(pairingId, link, { sys: "peer", online: false });
  return { request, events, capabilities, close };
}
