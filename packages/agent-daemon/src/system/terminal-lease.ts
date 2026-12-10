/**
 * 终端输入租约：同一时刻只允许一个远端连接往某个交互终端写入。
 *
 * - 桌面端本地输入不受影响（桌面始终可写）；
 * - 远端必须先 claimInput 拿到租约才能 terminal.input；
 * - 租约随输入续期，空闲超时自动失效；连接断开时释放该连接持有的全部租约。
 */

const DEFAULT_TTL_MS = 60_000;

interface Lease {
  terminalId: string;
  holderKey: string;
  clientId: string;
  expiresAt: number;
}

export class TerminalLeaseManager {
  private readonly leases = new Map<string, Lease>();

  private prune(terminalId: string, now: number): Lease | null {
    const lease = this.leases.get(terminalId);
    if (lease && lease.expiresAt <= now) {
      this.leases.delete(terminalId);
      return null;
    }
    return lease ?? null;
  }

  public claim(
    terminalId: string,
    holderKey: string,
    clientId: string,
    ttlMs = DEFAULT_TTL_MS
  ): { granted: boolean; holder: string | null; expiresAt: number | null } {
    const now = Date.now();
    const current = this.prune(terminalId, now);
    if (current && current.holderKey !== holderKey) {
      return { granted: false, holder: current.clientId, expiresAt: current.expiresAt };
    }
    const lease: Lease = { terminalId, holderKey, clientId, expiresAt: now + ttlMs };
    this.leases.set(terminalId, lease);
    return { granted: true, holder: clientId, expiresAt: lease.expiresAt };
  }

  public release(terminalId: string, holderKey: string): boolean {
    const current = this.leases.get(terminalId);
    if (!current || current.holderKey !== holderKey) return false;
    this.leases.delete(terminalId);
    return true;
  }

  public holds(terminalId: string, holderKey: string): boolean {
    const current = this.prune(terminalId, Date.now());
    return Boolean(current && current.holderKey === holderKey);
  }

  /** 写入时续期，避免长会话中途失锁 */
  public touch(terminalId: string, holderKey: string, ttlMs = DEFAULT_TTL_MS): void {
    const current = this.prune(terminalId, Date.now());
    if (current && current.holderKey === holderKey) current.expiresAt = Date.now() + ttlMs;
  }

  public describe(terminalId: string): { holder: string | null; expiresAt: number | null } {
    const current = this.prune(terminalId, Date.now());
    return { holder: current?.clientId ?? null, expiresAt: current?.expiresAt ?? null };
  }

  /** 连接断开：释放它持有的全部租约 */
  public releaseAll(holderKey: string): void {
    for (const [terminalId, lease] of [...this.leases]) {
      if (lease.holderKey === holderKey) this.leases.delete(terminalId);
    }
  }
}

export const terminalLeases = new TerminalLeaseManager();
