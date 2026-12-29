import { randomBytes, timingSafeEqual } from "node:crypto";
import dns from "node:dns/promises";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";

/**
 * 沙箱托管本地网络过滤代理（对标 OpenAI Codex `codex-rs/network-proxy`）：
 *
 * 当沙箱处于 `networkMode = "restricted"` 时：
 * - 代理仅监听 `127.0.0.1:<随机空闲端口>`，并要求每实例随机生成的 `Proxy-Authorization` 凭据；
 * - 支持标准 HTTP 转发与 HTTPS `CONNECT` 隧道；
 * - 强制域名白名单 / 黑名单（支持精确匹配与 `*.example.com` 通配，黑名单优先）；
 * - DNS 解析后阻断所有私网 / 回环 / 链路本地 / 云元数据 IP（SSRF 防护：`127.0.0.0/8`、
 *   `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、`100.64.0.0/10`、
 *   `::1`、`fc00::/7`、`fe80::/10` 及 IPv4-mapped IPv6）；
 * - 配合 macOS Seatbelt `(allow network-outbound (remote ip "localhost:<port>"))` 实现内核级强制走代理，
 *   命令无法通过直连 socket 或 `curl --noproxy` 绕过过滤策略。
 */

export interface NetworkProxyOptions {
  allowedDomains: readonly string[];
  blockedDomains: readonly string[];
  /** 是否允许访问私网/回环目标（默认 false，防 SSRF 与云元数据窃取） */
  allowPrivateTargets?: boolean;
  /** 可注入自定义 DNS 解析器（供单元测试离线验证 SSRF 拦截） */
  resolveHost?: (hostname: string) => Promise<string[]>;
}

export interface NetworkProxyAuditEntry {
  ts: number;
  method: string;
  host: string;
  port: number;
  allowed: boolean;
  reason: string;
}

export function normalizeDomain(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
}

export function matchDomainPattern(hostname: string, pattern: string): boolean {
  const host = normalizeDomain(hostname);
  const pat = pattern.trim().toLowerCase();
  if (!host || !pat) return false;
  if (pat === "*") return true;
  if (pat.startsWith("*.")) {
    const suffix = normalizeDomain(pat.slice(2));
    return Boolean(suffix) && (host === suffix || host.endsWith("." + suffix));
  }
  return host === normalizeDomain(pat);
}

/**
 * 判定目标域名是否符合白名单/黑名单策略：
 * 1. 命中 `blockedDomains` 立即拒绝；
 * 2. 若 `allowedDomains` 非空，必须至少命中一条才放行；
 * 3. 若 `allowedDomains` 为空，默认 fail-closed 拒绝（避免“受限模式未填白名单却全放行”）。
 */
export function evaluateDomainPolicy(
  hostname: string,
  allowedDomains: readonly string[],
  blockedDomains: readonly string[]
): { allowed: boolean; reason: string } {
  const host = normalizeDomain(hostname);
  if (!host) return { allowed: false, reason: "空目标主机名" };
  for (const blocked of blockedDomains) {
    if (matchDomainPattern(host, blocked)) {
      return { allowed: false, reason: `命中黑名单规则: ${blocked}` };
    }
  }
  if (allowedDomains.length === 0) {
    return { allowed: false, reason: "受限网络模式未配置允许域名白名单（默认拒绝）" };
  }
  for (const allowed of allowedDomains) {
    if (matchDomainPattern(host, allowed)) {
      return { allowed: true, reason: `命中白名单规则: ${allowed}` };
    }
  }
  return { allowed: false, reason: `目标域名 ${host} 不在白名单中` };
}

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums as [number, number, number, number];
}

/** 判定 IPv4/IPv6 地址是否属于私网、回环、链路本地、CGNAT 或未指定地址（SSRF 防护） */
export function isPrivateOrLocalIp(rawIp: string): boolean {
  let ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  // Canonicalize compressed, expanded and IPv4-mapped spellings before checking.
  if (net.isIPv6(ip)) {
    if (ip.includes("%")) return true;
    ip = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
    const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(ip);
    if (mapped) {
      const hi = parseInt(mapped[1], 16);
      const lo = parseInt(mapped[2], 16);
      ip = [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
    }
  }
  const v4 = parseIpv4(ip);
  if (v4) {
    const [a, b] = v4;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  // IPv6
  if (!net.isIPv6(ip) || ip.startsWith("::")) return true;
  if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // fc00::/7 ULA
  if (/^fe[89ab]/i.test(ip)) return true; // fe80::/10 link-local
  if (ip.startsWith("ff")) return true; // multicast
  return false;
}

export class SandboxNetworkProxy {
  private server: Server | null = null;
  private port = 0;
  private starting?: Promise<{ port: number; proxyUrl: string }>;
  private readonly sockets = new Set<Duplex>();
  private readonly authToken = randomBytes(18).toString("base64url");
  private readonly audit: NetworkProxyAuditEntry[] = [];
  private readonly expectedHeader: string;

  constructor(private readonly options: NetworkProxyOptions) {
    const basic = Buffer.from(`ocira:${this.authToken}`, "utf8").toString("base64");
    this.expectedHeader = `Basic ${basic}`;
  }

  public get proxyPort(): number {
    return this.port;
  }

  /** 带每会话鉴权凭据的代理 URL（注入给沙箱子进程 HTTP_PROXY / HTTPS_PROXY） */
  public get proxyUrl(): string {
    return `http://ocira:${this.authToken}@127.0.0.1:${this.port}`;
  }

  public getAuditLog(): readonly NetworkProxyAuditEntry[] {
    return this.audit;
  }

  private recordAudit(entry: Omit<NetworkProxyAuditEntry, "ts">) {
    this.audit.push({ ts: Date.now(), ...entry });
    if (this.audit.length > 200) this.audit.shift();
  }

  public verifyAuthHeader(headerValue: string | undefined): boolean {
    const provided = String(headerValue ?? "");
    const a = Buffer.from(provided, "utf8");
    const b = Buffer.from(this.expectedHeader, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private checkProxyAuth(req: IncomingMessage): boolean {
    return this.verifyAuthHeader(typeof req.headers["proxy-authorization"] === "string" ? req.headers["proxy-authorization"] : undefined);
  }

  public async authorizeTarget(
    method: string,
    hostname: string,
    port: number
  ): Promise<{ allowed: true; targetIp: string } | { allowed: false; status: number; reason: string }> {
    return this.resolveAndAuthorize(method, hostname, port);
  }

  private async resolveAndAuthorize(
    method: string,
    hostname: string,
    port: number
  ): Promise<{ allowed: true; targetIp: string } | { allowed: false; status: number; reason: string }> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      this.recordAudit({ method, host: hostname, port, allowed: false, reason: "端口非法" });
      return { allowed: false, status: 400, reason: "端口非法" };
    }
    const domainVerdict = evaluateDomainPolicy(hostname, this.options.allowedDomains, this.options.blockedDomains);
    if (!domainVerdict.allowed) {
      this.recordAudit({ method, host: hostname, port, allowed: false, reason: domainVerdict.reason });
      return { allowed: false, status: 403, reason: domainVerdict.reason };
    }

    const stripped = hostname.replace(/^\[|\]$/g, "");
    let ips: string[];
    if (net.isIP(stripped)) {
      ips = [stripped];
    } else {
      try {
        ips = this.options.resolveHost
          ? await this.options.resolveHost(stripped)
          : (await dns.lookup(stripped, { all: true })).map((item) => item.address);
      } catch {
        this.recordAudit({ method, host: hostname, port, allowed: false, reason: "DNS 解析失败" });
        return { allowed: false, status: 502, reason: "DNS 解析失败" };
      }
    }

    if (ips.length === 0 || ips.some(ip => !net.isIP(ip))) {
      this.recordAudit({ method, host: hostname, port, allowed: false, reason: "无可用解析地址" });
      return { allowed: false, status: 502, reason: "无可用解析地址" };
    }

    if (!this.options.allowPrivateTargets) {
      const blockedIp = ips.find((ip) => isPrivateOrLocalIp(ip));
      if (blockedIp) {
        const reason = `禁止通过沙箱代理访问私网或本地地址（${blockedIp}）`;
        this.recordAudit({ method, host: hostname, port, allowed: false, reason });
        return { allowed: false, status: 403, reason };
      }
    }

    this.recordAudit({ method, host: hostname, port, allowed: true, reason: domainVerdict.reason });
    return { allowed: true, targetIp: ips[0] };
  }

  private track(socket: Duplex) {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  }

  public start(): Promise<{ port: number; proxyUrl: string }> {
    return this.starting ??= this.listen();
  }

  private async listen() {
    const server = http.createServer((req, res) => {
      this.handleHttpRequest(req, res).catch(() => res.destroy());
    });
    server.on("connection", socket => this.track(socket));
    server.on("connect", (req, socket, head) => {
      this.handleConnect(req, socket, head).catch(() => socket.destroy());
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("托管网络代理未能获取监听端口");
    }
    this.server = server;
    this.port = addr.port;
    return { port: this.port, proxyUrl: this.proxyUrl };
  }

  public async stop(): Promise<void> {
    if (this.starting) await this.starting.catch(() => undefined);
    const current = this.server;
    this.starting = undefined;
    this.server = null;
    this.port = 0;
    if (!current) return;
    // server.close() alone does not close upgraded CONNECT tunnels or
    // incomplete requests. No session socket may outlive the command.
    await new Promise<void>(resolve => {
      current.close(() => resolve());
      for (const socket of this.sockets) socket.destroy();
      this.sockets.clear();
    });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse) {
    if (!this.checkProxyAuth(req)) {
      res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="OciraSandbox"' });
      res.end("Proxy authentication required");
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(req.url ?? "");
    } catch {
      res.writeHead(400);
      res.end("Invalid proxy request URL");
      return;
    }
    // TLS must use CONNECT. Never forward a plaintext request to a TLS port.
    if (parsed.protocol !== "http:") {
      res.writeHead(403);
      res.end("Unsupported protocol");
      return;
    }
    const port = parsed.port ? Number(parsed.port) : 80;
    const verdict = await this.resolveAndAuthorize(req.method ?? "GET", parsed.hostname, port);
    if (req.socket.destroyed || res.destroyed) return;
    if (!verdict.allowed) {
      res.writeHead(verdict.status, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`[SandboxNetworkProxy] ${verdict.reason}`);
      return;
    }

    const headers = { ...req.headers };
    delete headers["proxy-authorization"];
    delete headers["proxy-connection"];
    headers.host = parsed.host;

    const upstream = http.request(
      {
        host: verdict.targetIp, agent: false,
        port,
        method: req.method,
        path: `${parsed.pathname}${parsed.search}`,
        headers
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.on("error", () => res.destroy());
        upRes.pipe(res);
      }
    );
    res.once("close", () => upstream.destroy());
    upstream.once("socket", socket => {
      if (req.socket.destroyed) socket.destroy();
      else this.track(socket);
    });
    upstream.on("error", (err) => {
      if (res.destroyed) return;
      if (!res.headersSent) res.writeHead(502);
      res.end(`[SandboxNetworkProxy] 上游连接失败: ${err.message}`);
    });
    req.pipe(upstream);
  }

  private async handleConnect(req: IncomingMessage, clientSocket: Duplex, head: Buffer) {
    if (!this.checkProxyAuth(req)) {
      clientSocket.write("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"OciraSandbox\"\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const rawTarget = req.url ?? "";
    const colon = rawTarget.lastIndexOf(":");
    const hostname = colon > 0 ? rawTarget.slice(0, colon) : rawTarget;
    const port = colon > 0 ? Number(rawTarget.slice(colon + 1)) : 443;

    const verdict = await this.resolveAndAuthorize("CONNECT", hostname, port);
    if (clientSocket.destroyed) return;
    if (!verdict.allowed) {
      clientSocket.write(`HTTP/1.1 ${verdict.status} Forbidden\r\nContent-Type: text/plain\r\n\r\n[SandboxNetworkProxy] ${verdict.reason}`);
      clientSocket.destroy();
      return;
    }

    const upstream = net.connect(port, verdict.targetIp, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => {
      try {
        clientSocket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      } catch { /* ignore */ }
      clientSocket.destroy();
    });
    this.track(upstream);
    clientSocket.once("close", () => upstream.destroy());
    upstream.once("close", () => clientSocket.destroy());
  }
}
