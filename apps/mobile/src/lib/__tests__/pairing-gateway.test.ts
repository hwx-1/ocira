import assert from "node:assert/strict";
import test from "node:test";
import { matchesPairingGateway } from "../pairing-gateway";

const gateway = "https://relay.example.test/gateway";
test("pairing accepts the gateway QR and its web wrapper", () => {
  assert.equal(matchesPairingGateway(`${gateway}/v1/remote/pair?code=A#pk=k`, "", gateway), true);
  assert.equal(matchesPairingGateway("https://app.example.test/remote?code=A#pk=k", gateway, gateway), true);
});
test("pairing rejects different gateways and wrappers without a gateway", () => {
  assert.equal(matchesPairingGateway("https://other.example.test/v1/remote/pair?code=A", "", gateway), false);
  assert.equal(matchesPairingGateway("https://app.example.test/remote?code=A", "https://other.example.test", gateway), false);
  assert.equal(matchesPairingGateway("https://app.example.test/remote?code=A", "", gateway), false);
});
