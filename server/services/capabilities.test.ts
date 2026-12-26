import { describe, expect, it } from "vitest";
import rootPkg from "../../package.json";
import {
  ACCESS_LEVELS,
  ACCESS_LEVEL_META,
  CAPABILITIES,
  IMPLEMENTED_CAPABILITY_IDS,
  LEVEL_CAPABILITIES,
  PLANNED_CAPABILITY_IDS,
  buildAccessState,
  buildChannelLabel,
  parseAccessLevel,
  type AccessLevel
} from "../../shared/capabilities";
import { getAccessState, isCapabilityEnabled, resolveAccessLevel } from "./capabilities";

describe("нейтральная модель возможностей", () => {
  it("содержит 17 уникальных возможностей: 14 реализованных и 3 запланированных", () => {
    expect(ACCESS_LEVELS).toEqual(["beta", "free", "pro"]);
    expect(CAPABILITIES).toHaveLength(17);
    expect(new Set(CAPABILITIES.map((c) => c.id)).size).toBe(17);
    expect(IMPLEMENTED_CAPABILITY_IDS).toHaveLength(14);
    expect(IMPLEMENTED_CAPABILITY_IDS).toEqual(expect.arrayContaining(["bot.personal", "mini-app"]));
    expect(PLANNED_CAPABILITY_IDS).toHaveLength(3);
    expect(IMPLEMENTED_CAPABILITY_IDS).toHaveLength(CAPABILITIES.filter((c) => c.stage === "implemented").length);
    expect(PLANNED_CAPABILITY_IDS).toHaveLength(CAPABILITIES.filter((c) => c.stage === "planned").length);
    expect(PLANNED_CAPABILITY_IDS).toEqual([
      "cloud.monitoring",
      "cloud.sync",
      "bot.official"
    ]);
  });

  it("parseAccessLevel нормализует регистр и пробелы и отклоняет неизвестные значения", () => {
    expect(parseAccessLevel("beta")).toBe("beta");
    expect(parseAccessLevel(" FREE ")).toBe("free");
    expect(parseAccessLevel("Pro")).toBe("pro");
    for (const bad of ["", "gold", "paid", "beta2", null, undefined, 1, {}]) {
      expect(parseAccessLevel(bad), String(bad)).toBeNull();
    }
    expect(resolveAccessLevel("pro")).toBe("pro");
    expect(resolveAccessLevel("unknown")).toBe("beta");
    expect(resolveAccessLevel(undefined)).toBe("beta");
  });

  it("buildChannelLabel различает public, personal и произвольный канал", () => {
    expect(buildChannelLabel("public")).toBe("ПУБЛИЧНАЯ СБОРКА");
    expect(buildChannelLabel("PUBLIC")).toBe("ПУБЛИЧНАЯ СБОРКА");
    expect(buildChannelLabel(" personal ")).toBe("ЛИЧНАЯ СБОРКА");
    expect(buildChannelLabel("nightly")).toBe("СБОРКА NIGHTLY");
  });

  it("beta и free открывают только реализованные возможности, будущие остаются выключенными", () => {
    for (const level of ["beta", "free"] as AccessLevel[]) {
      const state = buildAccessState({ level, channel: "public", version: "0.6.0" });
      expect(state.level).toBe(level);
      expect(state.label).toBe(ACCESS_LEVEL_META[level].label);
      expect(state.beta).toBe(level === "beta");
      expect(state.channel).toBe("public");
      expect(state.channelLabel).toBe("ПУБЛИЧНАЯ СБОРКА");
      expect(state.version).toBe("0.6.0");
      expect(state.capabilities).toHaveLength(17);
      for (const cap of state.capabilities) {
        expect(cap.enabled, `${level}:${cap.id}`).toBe(cap.stage === "implemented");
      }
    }
    const beta = buildAccessState({ level: "beta", channel: "public", version: "0.6.0" });
    expect(beta.label).toBe("РЕЛИЗ");
    expect(beta.title).toBe("Релиз 1.0");
    expect(beta.beta).toBe(true);
    expect(beta.capabilities.filter((c) => c.enabled)).toHaveLength(14);
  });

  it("pro разрешает будущие id в политике, но запланированные возможности не включаются до реализации", () => {
    expect(LEVEL_CAPABILITIES.pro).toHaveLength(17);
    expect(LEVEL_CAPABILITIES.free).toHaveLength(14);
    const pro = buildAccessState({ level: "pro", channel: "personal", version: "0.6.0" });
    expect(pro.label).toBe("PRO");
    expect(pro.beta).toBe(false);
    expect(pro.channelLabel).toBe("ЛИЧНАЯ СБОРКА");
    expect(pro.capabilities).toHaveLength(17);
    for (const cap of pro.capabilities) {
      expect(cap.enabled, cap.id).toBe(cap.stage === "implemented");
    }
    expect(pro.capabilities.filter((c) => c.enabled)).toHaveLength(14);
    expect(isCapabilityEnabled(pro, "desktop.background")).toBe(true);
    expect(isCapabilityEnabled(pro, "desktop.window")).toBe(true);
  });

  it("getAccessState по умолчанию отдаёт публичный релиз с версией из package.json", () => {
    const state = getAccessState();
    expect(state.level).toBe("beta");
    expect(state.label).toBe("РЕЛИЗ");
    expect(state.title).toBe("Релиз 1.0");
    expect(state.channel).toBe(rootPkg.channel ?? "public");
    expect(state.version).toBe(rootPkg.version);
    expect(state.beta).toBe(true);
    expect(state.capabilities.filter((c) => c.enabled)).toHaveLength(14);
    expect(isCapabilityEnabled(state, "core.live-monitor")).toBe(true);
    expect(isCapabilityEnabled(state, "cloud.monitoring")).toBe(false);
  });

  it("getAccessState принимает явные режим, канал и версию и игнорирует неизвестный режим", () => {
    const custom = getAccessState({ level: "free", channel: "personal", version: "9.9.9" });
    expect(custom.level).toBe("free");
    expect(custom.label).toBe("FREE");
    expect(custom.beta).toBe(false);
    expect(custom.channel).toBe("personal");
    expect(custom.channelLabel).toBe("ЛИЧНАЯ СБОРКА");
    expect(custom.version).toBe("9.9.9");

    const fallback = getAccessState({ level: "enterprise", channel: "  ", version: "" });
    expect(fallback.level).toBe("beta");
    expect(fallback.channel).toBe(rootPkg.channel ?? "public");
    expect(fallback.version).toBe(rootPkg.version);
  });
});
