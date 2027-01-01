import {
  DESKTOP_UPDATE_EVENT,
  DesktopUpdatePublishInputSchema,
  type DesktopUpdateRelease
} from "@myagent/protocol-sdk";
import type { RelayDb } from "../db/index.js";

/**
 * 桌面端更新推送服务。
 *
 * - 事实来源仍是桌面端 updater 拉取的签名清单 latest.json；本服务只在「有新版本」时
 *   向订阅了 SSE 的客户端广播 `update.available`，由客户端自行校验并下载。
 * - 广播为进程内广播（单实例）：多实例部署时仅发布请求命中的实例上的连接会收到；
 *   进程重启后内存订阅者丢失，客户端重连时由快照事件补齐，最新元数据持久化在
 *   desktop_update_releases 表里（重启不丢）。
 */

export const UPDATE_CHANNEL = "stable";

interface ReleaseRow {
  version: string;
  published_at: number | string;
  notes: string | null;
  manifest_url: string | null;
  signature: string | null;
}

export interface UpdateSubscriber {
  /** 收到最新版本广播（连接快照与实时广播共用） */
  send(release: DesktopUpdateRelease): void;
  /** 进程优雅退出时要求关闭连接 */
  close(): void;
}

export interface PublishResult {
  release: DesktopUpdateRelease;
  /** false = 版本号与元数据都没变，未写库也未广播 */
  changed: boolean;
  /** 本次广播覆盖的订阅连接数 */
  delivered: number;
}

/** 事件 id：版本号 + 发布时间，客户端据此去重（同版本不同发布时间视为新事件） */
export function updateStreamId(release: DesktopUpdateRelease): string {
  return `${release.version}:${release.publishedAt}`;
}

/** 一帧 SSE（id + event + data） */
export function formatUpdateFrame(release: DesktopUpdateRelease): string {
  return `id: ${updateStreamId(release)}\nevent: ${DESKTOP_UPDATE_EVENT}\ndata: ${JSON.stringify(release)}\n\n`;
}

function sameRelease(a: DesktopUpdateRelease, b: DesktopUpdateRelease): boolean {
  return (
    a.version === b.version &&
    a.publishedAt === b.publishedAt &&
    (a.notes ?? "") === (b.notes ?? "") &&
    (a.manifestUrl ?? "") === (b.manifestUrl ?? "") &&
    (a.signature ?? "") === (b.signature ?? "")
  );
}

function toRelease(row: ReleaseRow): DesktopUpdateRelease {
  return {
    version: row.version,
    publishedAt: Number(row.published_at),
    ...(row.notes ? { notes: row.notes } : {}),
    ...(row.manifest_url ? { manifestUrl: row.manifest_url } : {}),
    ...(row.signature ? { signature: row.signature } : {})
  };
}

export class UpdatePushService {
  /** 订阅连接集合；所有已登录账号收到同一份全局更新事件（桌面端是同一套发布通道） */
  private readonly subscribers = new Set<UpdateSubscriber>();

  constructor(private readonly db: RelayDb) {}

  /** 最近一次发布的更新元数据；从未发布过返回 null */
  async latest(): Promise<DesktopUpdateRelease | null> {
    const rows = await this.db.query<ReleaseRow>(
      "SELECT version, published_at, notes, manifest_url, signature FROM desktop_update_releases WHERE channel = $1",
      [UPDATE_CHANNEL]
    );
    return rows[0] ? toRelease(rows[0]) : null;
  }

  /**
   * 发布/变更更新元数据：写库并在内容确有变化时向所有订阅连接广播。
   * 幂等：重复提交同一版本且元数据未变时不写库、不广播（发布流水线重跑安全）。
   */
  async publish(raw: unknown): Promise<PublishResult> {
    const input = DesktopUpdatePublishInputSchema.parse(raw);
    const release: DesktopUpdateRelease = {
      version: input.version,
      publishedAt: input.publishedAt ?? Date.now(),
      ...(input.notes ? { notes: input.notes } : {}),
      ...(input.manifestUrl ? { manifestUrl: input.manifestUrl } : {}),
      ...(input.signature ? { signature: input.signature } : {})
    };
    const previous = await this.latest();
    if (previous && sameRelease(previous, release)) {
      return { release: previous, changed: false, delivered: 0 };
    }
    await this.db.query(
      "INSERT INTO desktop_update_releases (channel, version, published_at, notes, manifest_url, signature, updated_at) " +
        "VALUES ($1, $2, $3, $4, $5, $6, $7) " +
        "ON CONFLICT (channel) DO UPDATE SET version = EXCLUDED.version, published_at = EXCLUDED.published_at, " +
        "notes = EXCLUDED.notes, manifest_url = EXCLUDED.manifest_url, signature = EXCLUDED.signature, " +
        "updated_at = EXCLUDED.updated_at",
      [
        UPDATE_CHANNEL,
        release.version,
        release.publishedAt,
        release.notes ?? null,
        release.manifestUrl ?? null,
        release.signature ?? null,
        Date.now()
      ]
    );
    return { release, changed: true, delivered: this.broadcast(release) };
  }

  /** 注册一条 SSE 订阅；返回取消订阅函数（连接关闭时调用，幂等） */
  subscribe(subscriber: UpdateSubscriber): () => void {
    this.subscribers.add(subscriber);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  /** 向所有订阅连接广播；单条连接写入失败不影响其他连接 */
  private broadcast(release: DesktopUpdateRelease): number {
    let delivered = 0;
    for (const subscriber of [...this.subscribers]) {
      try {
        subscriber.send(release);
        delivered++;
      } catch {
        this.subscribers.delete(subscriber);
      }
    }
    return delivered;
  }

  /** 进程退出时主动结束所有 SSE 长连接，避免 server.close() 被挂住 */
  closeAll() {
    for (const subscriber of [...this.subscribers]) {
      try {
        subscriber.close();
      } catch {
        // 关闭失败直接忽略
      }
    }
    this.subscribers.clear();
  }
}
