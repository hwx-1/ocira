// A wrapped web link must name the current gateway explicitly. Direct QR links
// must originate from its pairing endpoint. Never use the link as a fetch base.
export function matchesPairingGateway(raw: string, relayParam: string, currentGateway: string): boolean {
  const gateway = currentGateway.replace(/\/+$/, "");
  const page = raw.trim().split(/[?#]/, 1)[0].replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s\\?#@]+$/i.test(gateway)) return false;
  if (relayParam && relayParam.replace(/\/+$/, "") !== gateway) return false;
  if (page === `${gateway}/v1/remote/pair`) return true;
  return Boolean(relayParam && /^https?:\/\/[^\s\\?#@]+\/remote$/i.test(page));
}
