/** 只比较稳定的 major.minor.patch；预发布版本不参与插件依赖自动满足。 */
export interface SemVer {
  major: number;
  minor: number;
  patch: number;
}

export function parseSemVer(value: string): SemVer | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function compareSemVer(a: SemVer, b: SemVer): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/** 支持 ^1.2.0、~1.2.0、>=1.0.0、1.x、* 和精确版本；未知范围 fail closed。 */
export function satisfiesVersion(actual: string, range = "*"): boolean {
  const version = parseSemVer(actual);
  if (!version) return false;
  const trimmed = range.trim();
  if (!trimmed || trimmed === "*" || trimmed === "latest") return true;

  if (trimmed.startsWith("^")) {
    const base = parseSemVer(trimmed.slice(1));
    if (!base) return false;
    if (compareSemVer(version, base) < 0) return false;
    const upper = base.major > 0
      ? { major: base.major + 1, minor: 0, patch: 0 }
      : base.minor > 0
        ? { major: 0, minor: base.minor + 1, patch: 0 }
        : { major: 0, minor: 0, patch: base.patch + 1 };
    return compareSemVer(version, upper) < 0;
  }
  if (trimmed.startsWith("~")) {
    const base = parseSemVer(trimmed.slice(1));
    if (!base) return false;
    return compareSemVer(version, base) >= 0 && version.major === base.major && version.minor === base.minor;
  }
  if (trimmed.startsWith(">=")) {
    const base = parseSemVer(trimmed.slice(2));
    return Boolean(base && compareSemVer(version, base) >= 0);
  }
  if (trimmed.endsWith(".x")) {
    const parts = trimmed.slice(0, -2).split(".");
    if (parts.length > 2) return false;
    if (!/^\d+$/.test(parts[0])) return false;
    if (parts.length === 1) return version.major === Number(parts[0]);
    return version.major === Number(parts[0]) && version.minor === Number(parts[1]);
  }
  const exact = parseSemVer(trimmed);
  return Boolean(exact && compareSemVer(version, exact) === 0);
}

/** 扩展点 API 使用 major 兼容：1.x 插件可运行在 1.y 内核。 */
export function isApiCompatible(actual: string, required: string): boolean {
  const a = parseSemVer(actual);
  const r = parseSemVer(required);
  return Boolean(a && r && a.major === r.major && compareSemVer(a, r) >= 0);
}
