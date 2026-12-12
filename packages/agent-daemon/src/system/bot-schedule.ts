/**
 * 轻量 cron：支持 5 段（分 时 日 月 周）、* / 数字 / 列表 / 范围 / 步长，
 * 以及 hourly / daily / weekdays / weekly。按 IANA 时区的本地日历匹配。
 * 不支持秒、年份、L/W/# 或 RRULE。
 */

interface CronField {
  values: Set<number>;
  min: number;
  max: number;
  /** 该字段是否为 *（标准 cron：日月与星期的 AND/OR 语义需要） */
  wildcard: boolean;
}

export interface ScheduleDescriptor {
  expression: string;
  timezone: string;
  fields: [CronField, CronField, CronField, CronField, CronField];
}

const PRESETS: Record<string, string> = {
  hourly: "0 * * * *",
  daily: "0 9 * * *",
  weekdays: "0 9 * * 1-5",
  weekly: "0 9 * * 1"
};

function parseField(raw: string, min: number, max: number, label: string): CronField {
  const values = new Set<number>();
  for (const part of raw.split(",")) {
    if (!part) throw new Error(`cron ${label} 字段为空`);
    const [base, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step <= 0) throw new Error(`cron ${label} 步长无效: ${part}`);
    let start = min;
    let end = max;
    if (base !== "*") {
      const range = base.split("-");
      if (range.length > 2) throw new Error(`cron ${label} 范围无效: ${base}`);
      start = Number(range[0]);
      end = range.length === 2 ? Number(range[1]) : start;
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      throw new Error(`cron ${label} 超出 ${min}-${max}: ${base}`);
    }
    for (let n = start; n <= end; n += step) values.add(n);
  }
  return { values, min, max, wildcard: raw === "*" };
}

export function normalizeSchedule(expression: string | null | undefined): string {
  const raw = String(expression ?? "").trim().toLowerCase();
  const preset = PRESETS[raw];
  return (preset ?? raw).split(/\s+/).join(" ");
}

export function validateTimezone(timezone: string): string {
  const value = String(timezone || "").trim() || "Asia/Shanghai";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format();
    return value;
  } catch {
    throw new Error(`无效时区: ${value}`);
  }
}

export function parseSchedule(expression: string, timezone = "Asia/Shanghai"): ScheduleDescriptor {
  const normalized = normalizeSchedule(expression);
  const parts = normalized.split(" ");
  if (parts.length !== 5) throw new Error("调度必须是 5 段 cron，或 hourly/daily/weekdays/weekly 预设");
  return {
    expression: normalized,
    timezone: validateTimezone(timezone),
    fields: [
      parseField(parts[0], 0, 59, "分钟"),
      parseField(parts[1], 0, 23, "小时"),
      parseField(parts[2], 1, 31, "日期"),
      parseField(parts[3], 1, 12, "月份"),
      // JS Date.getDay：0=周日；cron 7 也表示周日。
      parseField(parts[4].split(",").map((v) => (v === "7" ? "0" : v)).join(","), 0, 6, "星期")
    ]
  };
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function localParts(epochMs: number, timezone: string) {
  let formatter = formatterCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
      hourCycle: "h23"
    });
    formatterCache.set(timezone, formatter);
  }
  const map: Record<string, string> = {};
  for (const part of formatter.formatToParts(new Date(epochMs))) {
    if (part.type !== "literal") map[part.type] = part.value;
  }
  const date = new Date(epochMs);
  // 星期必须按目标时区计算，不能使用服务器本地时区。
  const weekdayFormatter = new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short" });
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(weekdayFormatter.format(date));
  return {
    year: Number(map.year), month: Number(map.month), day: Number(map.day),
    hour: Number(map.hour), minute: Number(map.minute), second: Number(map.second), weekday
  };
}

function dayMatches(descriptor: ScheduleDescriptor, time: ReturnType<typeof localParts>): boolean {
  const [, , day, , weekday] = descriptor.fields;
  const dom = day.values.has(time.day);
  const dow = weekday.values.has(time.weekday);
  // vixie-cron：日和星期都非 * 时，任一匹配即可；否则两者都必须匹配。
  return !day.wildcard && !weekday.wildcard ? dom || dow : dom && dow;
}

function matches(descriptor: ScheduleDescriptor, time: ReturnType<typeof localParts>): boolean {
  const [minute, hour, , month] = descriptor.fields;
  return minute.values.has(time.minute) && hour.values.has(time.hour) &&
    month.values.has(time.month) && dayMatches(descriptor, time);
}

/** 把 IANA 时区的本地墙钟时间近似换算为 epoch ms；用当前偏移迭代两次即可处理常规 DST。 */
function zonedWallTimeToMs(wall: string, timezone: string, guessMs: number): number {
  let guess = guessMs;
  for (let i = 0; i < 3; i++) {
    const parts = localParts(guess, timezone);
    const desired = Date.parse(`${wall}Z`);
    const actual = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0);
    const next = guess + (desired - actual);
    if (Math.abs(next - guess) < 1000) break;
    guess = next;
  }
  return Math.floor(guess / 60_000) * 60_000;
}

/**
 * 严格返回 afterMs 之后的下一个匹配分钟。最多搜索 8 年（覆盖公历世纪年间隔的最长闰年周期）。
 * 按分钟推进并使用 UTC 毫秒作为搜索时钟，DST 切换时重复本地时间可能产生两个触发点；
 * scheduledKey 使用实际本地日历 + epoch 分钟由调用方去重。
 */
export function nextRunAt(expression: string, timezone: string, afterMs: number): number {
  const descriptor = parseSchedule(expression, timezone);
  const start = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const limit = start + 8 * 367 * 24 * 60 * 60_000;
  // 防御性迭代上限：即使 Intl/DST 数据异常，也不能让 RPC 同步计算永久阻塞。
  let iterations = 0;
  for (let t = start; t <= limit && iterations < 200_000; iterations++) {
    const local = localParts(t, descriptor.timezone);
    const [, , day, month, weekday] = descriptor.fields;
    const dom = day.values.has(local.day);
    const dow = weekday.values.has(local.weekday);
    const datePossible = month.values.has(local.month) &&
      (!day.wildcard && !weekday.wildcard ? dom || dow : dom && dow);
    // 日期不可能时推进到目标时区的下一日本地 00:00，而不是保留当前小时继续加一小时；
    // 否则从日中开始搜索午夜任务时，跨过零点后可能跳过当天的 00:00。
    if (!datePossible) {
      const nextDay = new Date(Date.UTC(local.year, local.month - 1, local.day + 1, 0, 0, 0));
      const target = `${nextDay.getUTCFullYear()}-${String(nextDay.getUTCMonth() + 1).padStart(2, "0")}-${String(nextDay.getUTCDate()).padStart(2, "0")}T00:00:00`;
      const advanced = zonedWallTimeToMs(target, descriptor.timezone, t + 24 * 60 * 60_000);
      // DST 可能让目标零点不存在（时钟直接从 23:59 跳到 01:00），换算结果可能仍停在原时刻。
      // 必须保证 t 严格增大，下一轮按真实本地日期重新判断，绝不能让同步调度搜索死循环。
      t = advanced > t ? advanced : t + 60 * 60_000;
      continue;
    }
    if (matches(descriptor, local)) return t;
    t += 60_000;
  }
  throw new Error("未来 8 年内没有匹配的调度时间");
}

/** 到期调度的幂等键：计划分钟的 epoch，避免重启/多 tick 重复运行。 */
export function scheduleKey(scheduledAt: number): string {
  return `schedule:${Math.floor(scheduledAt / 60_000)}`;
}

export function isDue(nextRunAtMs: number | null, nowMs: number): boolean {
  return typeof nextRunAtMs === "number" && Number.isFinite(nextRunAtMs) && nextRunAtMs <= nowMs;
}
