import rootPkg from "../../package.json";
import {
  buildAccessState,
  parseAccessLevel,
  type AccessLevel,
  type AccessStateDTO,
  type CapabilityId
} from "../../shared/capabilities";

export interface AccessOptions {
  /** Явный режим доступа; по умолчанию BETA (публичная бета, все реализованные возможности открыты). */
  level?: AccessLevel | string | null;
  /** Канал сборки: public или personal; по умолчанию из package.json. */
  channel?: string | null;
  /** Версия сборки для отчёта; по умолчанию из package.json. */
  version?: string | null;
}

export function resolveAccessLevel(level?: AccessLevel | string | null): AccessLevel {
  return parseAccessLevel(level) ?? "beta";
}

/** Собирает состояние доступа и возможностей для диагностики и /api/access. */
export function getAccessState(opts: AccessOptions = {}): AccessStateDTO {
  const channel = (opts.channel && opts.channel.trim()) || rootPkg.channel || "public";
  const version = (opts.version && opts.version.trim()) || rootPkg.version;
  return buildAccessState({
    level: resolveAccessLevel(opts.level),
    channel,
    version
  });
}

export function isCapabilityEnabled(access: AccessStateDTO, id: CapabilityId): boolean {
  return access.capabilities.some((c) => c.id === id && c.enabled);
}
