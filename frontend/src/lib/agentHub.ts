/**
 * Pure helpers for the Agent Connect & Smart Paste Import hub (/agent).
 * Zero React/DOM imports so Node --experimental-strip-types tests run directly.
 */

import type {
  BeanRecord,
  CoffeePour,
  CoffeeRecipeContent,
  PourPattern,
  RecipeContent,
  TeaPour,
  TeaRecipeContent,
  TempValue,
  Vibration,
} from "../api.ts";
import { evaluateBeanFreshness } from "./beanDomain.ts";
import { validateLocalContent } from "./localRecipes.ts";
import { isCoffeeContent } from "./recipeDomain.ts";

export const MAX_PASTE_BYTES = 32_768;
export const MCP_TOKEN_PLACEHOLDER = "<YOUR_XBLOOM_TOKEN>";
export const DEFAULT_MCP_SERVER_NAME = "xbloom-studio";

export type McpClientId = "antigravity" | "claude-code" | "codex" | "generic";
export type PromptStyle = "hot" | "flash-brew" | "tea";
export type PromptLocale = "zh-CN" | "en";

export type McpConfigSnippet = {
  id: McpClientId;
  language: "json" | "bash" | "toml";
  code: string;
  usesLiveToken: boolean;
};

export type ValidationGuard = {
  /** Increment sequence for a new validation request and return its token. */
  next: () => number;
  /** Immediately invalidate any in-flight request (e.g. on textarea edit). */
  invalidate: () => number;
  /** True only when `seq` matches the latest issued sequence. */
  isCurrent: (seq: number) => boolean;
  /** Read current sequence number. */
  current: () => number;
};

export type ParsedRecipeSummary = {
  kind: string;
  storageKind: "coffee" | "tea";
  name: string;
  dripper: string | null;
  doseOrLeafG: number;
  waterOrSteepMl: number;
  grind: number | null;
  ratio: number | null;
  iceG: number | null;
  hotWaterMl: number | null;
  bypassMl: number | null;
  pourCount: number;
  totalPourMl: number;
};

export type BasicParseResult =
  | {
      ok: true;
      content: RecipeContent;
      summary: ParsedRecipeSummary;
      sourceFormat: "json" | "yaml";
    }
  | {
      ok: false;
      error: string;
    };

const UNSAFE_PAYLOAD_KEYS = new Set([
  "path",
  "file",
  "file_path",
  "filepath",
  "local_path",
  "recipe_path",
  "recipe_file",
  "source_path",
  "output_path",
  "cwd",
  "dir",
  "directory",
  "__proto__",
  "constructor",
  "prototype",
]);

const FLASH_ALIASES = new Set([
  "flash-brew",
  "flash_brew",
  "flash",
  "japanese-iced",
  "japanese_iced",
  "japanese-iced-coffee",
  "japanese_iced_coffee",
  "iced",
  "iced-filter",
]);

const VALID_PATTERNS = new Set<PourPattern>(["spiral", "circular", "center", "ring"]);
const VALID_VIBRATIONS = new Set<Vibration>(["none", "before", "after", "both"]);

const utf8Encoder = new TextEncoder();

export function getUtf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export function formatByteLimitInfo(text: string): {
  bytes: number;
  maxBytes: number;
  exceeded: boolean;
} {
  const bytes = getUtf8ByteLength(text);
  return {
    bytes,
    maxBytes: MAX_PASTE_BYTES,
    exceeded: bytes > MAX_PASTE_BYTES,
  };
}

export function buildMcpEndpointUrl(
  origin: string,
  endpointPath = "/api/mcp",
): string {
  const base = origin.trim().replace(/\/+$/, "");
  const rawPath = (endpointPath || "/api/mcp").trim();
  if (/^https?:\/\//i.test(rawPath)) {
    return rawPath.replace(/\/+$/, "");
  }
  const path = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  return `${base}${path.replace(/\/+$/, "") || "/api/mcp"}`;
}

function escapeTomlString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
}

function quoteShellArg(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
    return value;
  }
  return `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
}

export function buildMcpConfigSnippets(opts: {
  endpointUrl: string;
  token?: string | null;
  serverName?: string;
}): Record<McpClientId, McpConfigSnippet> {
  const url = opts.endpointUrl.trim();
  const trimmedToken = opts.token?.trim() || "";
  const usesLiveToken = trimmedToken.length > 0;
  const tokenValue = usesLiveToken ? trimmedToken : MCP_TOKEN_PLACEHOLDER;
  const authHeader = `Bearer ${tokenValue}`;
  const serverName =
    opts.serverName?.trim().replace(/[^A-Za-z0-9_-]/g, "-") ||
    DEFAULT_MCP_SERVER_NAME;

  const antigravityJson = JSON.stringify(
    {
      mcpServers: {
        [serverName]: {
          serverUrl: url,
          headers: {
            Authorization: authHeader,
          },
        },
      },
    },
    null,
    2,
  );

  const claudeCmd = [
    "claude mcp add --transport http",
    quoteShellArg(serverName),
    quoteShellArg(url),
    "--header",
    quoteShellArg(`Authorization: ${authHeader}`),
  ].join(" ");

  const codexToml = [
    `[mcp_servers.${serverName}]`,
    `url = "${escapeTomlString(url)}"`,
    `http_headers = { Authorization = "${escapeTomlString(authHeader)}" }`,
  ].join("\n");

  const genericJson = JSON.stringify(
    {
      name: serverName,
      transport: "streamable-http",
      url,
      headers: {
        Authorization: authHeader,
      },
    },
    null,
    2,
  );

  return {
    antigravity: {
      id: "antigravity",
      language: "json",
      code: antigravityJson,
      usesLiveToken,
    },
    "claude-code": {
      id: "claude-code",
      language: "bash",
      code: claudeCmd,
      usesLiveToken,
    },
    codex: {
      id: "codex",
      language: "toml",
      code: codexToml,
      usesLiveToken,
    },
    generic: {
      id: "generic",
      language: "json",
      code: genericJson,
      usesLiveToken,
    },
  };
}

export function formatResourceLabel(uri: string): string {
  const trimmed = uri.trim();
  if (trimmed.startsWith("xbloom://knowledge/")) {
    return trimmed.slice("xbloom://knowledge/".length);
  }
  if (trimmed.startsWith("xbloom://")) {
    return trimmed.slice("xbloom://".length);
  }
  return trimmed;
}

export function formatValidationErrorMessage(err: unknown): string {
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object") {
    const obj = err as { message?: unknown; category?: unknown; error?: unknown };
    if (typeof obj.message === "string" && obj.message.trim()) {
      return obj.message.trim();
    }
    if (typeof obj.error === "string" && obj.error.trim()) {
      return obj.error.trim();
    }
    if (typeof obj.category === "string" && obj.category.trim()) {
      return obj.category.trim();
    }
  }
  return "Recipe validation failed";
}

/**
 * Stale-validation sequence guard (Astra O3):
 * Editing input calls invalidate() immediately so any earlier in-flight
 * validation response is dropped and never overwrites newer state.
 */
export function createValidationGuard(): ValidationGuard {
  let seq = 0;
  return {
    next: () => {
      seq += 1;
      return seq;
    },
    invalidate: () => {
      seq += 1;
      return seq;
    },
    isCurrent: (candidate: number) => candidate === seq,
    current: () => seq,
  };
}

export function buildBeanPrompt(
  bean: BeanRecord | null,
  style: PromptStyle,
  locale: PromptLocale = "zh-CN",
): string {
  const isZh = locale === "zh-CN";
  const lines: string[] = [];

  if (isZh) {
    const styleLabel =
      style === "flash-brew"
        ? "闪冲冰咖啡 (flash-brew)"
        : style === "tea"
          ? "茶饮分泡 (tea)"
          : "热冲手冲 (hot)";
    lines.push("请为我的 xBloom Studio 设计一条可直接校验导入的冲煮配方。");
    lines.push(`目标模式：${styleLabel}`);
    lines.push("");
    if (style !== "tea") {
      lines.push("## 咖啡豆信息");
      if (bean) {
        lines.push(`- 名称：${bean.name}`);
        if (bean.roaster) lines.push(`- 烘焙商：${bean.roaster}`);
        if (bean.origin) lines.push(`- 产区：${bean.origin}`);
        if (bean.process) lines.push(`- 处理法：${bean.process}`);
        if (bean.roast_level) lines.push(`- 烘焙度：${bean.roast_level}`);
        if (bean.altitude) lines.push(`- 海拔：${bean.altitude}`);
        if (bean.flavor_notes) lines.push(`- 风味标注：${bean.flavor_notes}`);
        if (bean.roast_date) {
          const fresh = evaluateBeanFreshness(bean);
          const age = fresh ? `（养豆第 ${fresh.ageDays} 天，状态：${fresh.stage}）` : "";
          lines.push(`- 烘焙日期：${bean.roast_date}${age}`);
        }
        if (bean.notes) lines.push(`- 备注：${bean.notes}`);
      } else {
        lines.push("- （通用新豆：请根据我随后补充的豆袋信息或风味目标设计）");
      }
    } else {
      lines.push("## 茶叶信息");
      lines.push("- （请根据我随后补充的茶类、产地与嫩度设计）");
    }
    lines.push("");
    lines.push("## 输出要求（严格遵守 Schema）");
    lines.push("只输出一个合法的 YAML 代码块，不要包含任何本地文件路径字段。");
    if (style === "tea") {
      lines.push("```yaml");
      lines.push("name: 茶叶配方名称");
      lines.push("kind: tea");
      lines.push("leaf_g: 4             # 范围 3.0 - 5.0");
      lines.push("output_ml_per_steep: 120   # 范围 80 - 160");
      lines.push("pours:");
      lines.push("  - label: 第一泡");
      lines.push("    ml: 90            # 每泡范围 40 - 100");
      lines.push("    temp_c: 92        # 数值 70 - 99");
      lines.push("    pattern: center   # spiral | circular | center | ring");
      lines.push("    pause_s: 20       # 1 - 120");
      lines.push("    flow_ml_s: 3.5    # 范围 3.0 - 3.5（步进 0.1）");
      lines.push("```");
      lines.push("约束：leaf_g 3–5；output_ml_per_steep 80–160；每泡 ml 40–100；temp_c 70–99；flow_ml_s 3.0–3.5（0.1 步进）。");
    } else if (style === "flash-brew") {
      lines.push("```yaml");
      lines.push("name: 闪冲配方名称");
      lines.push("kind: flash-brew");
      lines.push("dripper: Omni Dripper 2");
      lines.push("dose_g: 15            # 整数 5 - 18");
      lines.push("grind: 52             # 35 - 75（预磨/xPod 用 0）");
      lines.push("ratio: 10             # 热水萃取比 hot_water_ml / dose_g（范围 8 - 14）");
      lines.push("water_ml: 240         # 最终饮品总水冰量 = hot_water_ml + ice_g（禁 bypass_ml）");
      lines.push("hot_water_ml: 150     # 各段 pours.ml 之和必须等于 hot_water_ml");
      lines.push("ice_g: 90             # 杯底预称冰块 40 - 180");
      lines.push("note: 简洁说明风味策略与冰量比例");
      lines.push("pours:");
      lines.push("  - label: Bloom");
      lines.push("    ml: 40            # 单段 10 - 127");
      lines.push("    temp_c: 93        # 40 - 95（96/97 无效），或 RT / BP");
      lines.push("    pattern: spiral   # spiral | circular | center（首段不能为 center）");
      lines.push("    vibration: none   # none | before | after | both");
      lines.push("    pause_s: 25       # 0 - 60");
      lines.push("    rpm: 90           # center 时设为 0；其余各段统一取 60-120 的 10 倍数");
      lines.push("    flow_ml_s: 3.0    # 3.0 - 3.5（步进 0.1）");
      lines.push("  - label: Main");
      lines.push("    ml: 60");
      lines.push("    temp_c: 92");
      lines.push("    pattern: spiral");
      lines.push("    vibration: none");
      lines.push("    pause_s: 10");
      lines.push("    rpm: 90");
      lines.push("    flow_ml_s: 3.2");
      lines.push("  - label: Finish");
      lines.push("    ml: 50");
      lines.push("    temp_c: 91");
      lines.push("    pattern: circular");
      lines.push("    vibration: none");
      lines.push("    pause_s: 0");
      lines.push("    rpm: 90");
      lines.push("    flow_ml_s: 3.2");
      lines.push("```");
      lines.push("约束：默认 Omni Dripper 2；pours.ml 之和 = hot_water_ml = dose_g * ratio；water_ml = hot_water_ml + ice_g；禁设 bypass_ml；严禁编造不存在的官方烘焙卡。");
    } else {
      lines.push("```yaml");
      lines.push("name: 热冲配方名称");
      lines.push("kind: hot");
      lines.push("dripper: Omni Dripper 2");
      lines.push("dose_g: 15            # 整数 5 - 18");
      lines.push("grind: 56             # 35 - 75（预磨/xPod 用 0）");
      lines.push("ratio: 16             # 范围 12 - 20");
      lines.push("water_ml: 240         # dose_g * ratio");
      lines.push("note: 简洁说明萃取思路与风味重点");
      lines.push("pours:");
      lines.push("  - label: Bloom");
      lines.push("    ml: 45            # 单段 10 - 127");
      lines.push("    temp_c: 93        # 40 - 95（96/97 无效），或 RT / BP");
      lines.push("    pattern: spiral   # spiral | circular | center（首段不能为 center）");
      lines.push("    vibration: after  # none | before | after | both");
      lines.push("    pause_s: 30       # 0 - 60");
      lines.push("    rpm: 90           # center 时设为 0；其余各段统一取 60-120 的 10 倍数");
      lines.push("    flow_ml_s: 3.0    # 3.0 - 3.5（步进 0.1）");
      lines.push("  - label: Pour 2");
      lines.push("    ml: 100");
      lines.push("    temp_c: 92");
      lines.push("    pattern: circular");
      lines.push("    vibration: none");
      lines.push("    pause_s: 15");
      lines.push("    rpm: 90");
      lines.push("    flow_ml_s: 3.2");
      lines.push("  - label: Pour 3");
      lines.push("    ml: 95");
      lines.push("    temp_c: 91");
      lines.push("    pattern: spiral");
      lines.push("    vibration: none");
      lines.push("    pause_s: 0");
      lines.push("    rpm: 90");
      lines.push("    flow_ml_s: 3.2");
      lines.push("```");
      lines.push("约束：默认 Omni Dripper 2；pours.ml 之和 = water_ml；grind 35–75（或 0）；temp_c 40–95 / RT / BP；flow_ml_s 3.0–3.5；首段禁用 center；不要编造不存在的官方烘焙卡。");
    }
    return lines.join("\n");
  }

  const styleLabel =
    style === "flash-brew"
      ? "Flash-brew iced coffee (flash-brew)"
      : style === "tea"
        ? "Multi-steep tea (tea)"
        : "Hot pour-over (hot)";
  lines.push("Design a brew recipe for my xBloom Studio that can be validated and imported directly.");
  lines.push(`Target style: ${styleLabel}`);
  lines.push("");
  if (style !== "tea") {
    lines.push("## Bean Context");
    if (bean) {
      lines.push(`- Name: ${bean.name}`);
      if (bean.roaster) lines.push(`- Roaster: ${bean.roaster}`);
      if (bean.origin) lines.push(`- Origin: ${bean.origin}`);
      if (bean.process) lines.push(`- Process: ${bean.process}`);
      if (bean.roast_level) lines.push(`- Roast level: ${bean.roast_level}`);
      if (bean.altitude) lines.push(`- Altitude: ${bean.altitude}`);
      if (bean.flavor_notes) lines.push(`- Flavor notes: ${bean.flavor_notes}`);
      if (bean.roast_date) {
        const fresh = evaluateBeanFreshness(bean);
        const age = fresh ? ` (Day ${fresh.ageDays}, ${fresh.stage})` : "";
        lines.push(`- Roast date: ${bean.roast_date}${age}`);
      }
      if (bean.notes) lines.push(`- Notes: ${bean.notes}`);
    } else {
      lines.push("- (Generic new bean: use the bag details or flavor notes I share next)");
    }
  } else {
    lines.push("## Tea Context");
    lines.push("- (Use the tea variety, origin, and leaf tenderness I share next)");
  }
  lines.push("");
  lines.push("## Output Format (Strict Schema)");
  lines.push("Return only one valid YAML code block with no local file path fields.");
  if (style === "tea") {
    lines.push("```yaml");
    lines.push("name: Tea Recipe Name");
    lines.push("kind: tea");
    lines.push("leaf_g: 4             # 3.0 - 5.0");
    lines.push("output_ml_per_steep: 120   # 80 - 160");
    lines.push("pours:");
    lines.push("  - label: Steep 1");
    lines.push("    ml: 90            # 40 - 100 per steep");
    lines.push("    temp_c: 92        # numeric 70 - 99");
    lines.push("    pattern: center   # spiral | circular | center | ring");
    lines.push("    pause_s: 20       # 1 - 120");
    lines.push("    flow_ml_s: 3.5    # 3.0 - 3.5 (0.1 step)");
    lines.push("```");
    lines.push("Rules: leaf_g 3-5; output_ml_per_steep 80-160; each pour ml 40-100; numeric temp_c 70-99; flow_ml_s 3.0-3.5 (0.1 step).");
  } else if (style === "flash-brew") {
    lines.push("```yaml");
    lines.push("name: Flash-Brew Recipe Name");
    lines.push("kind: flash-brew");
    lines.push("dripper: Omni Dripper 2");
    lines.push("dose_g: 15            # integer 5 - 18");
    lines.push("grind: 52             # 35 - 75 (or 0 for pre-ground/xPod)");
    lines.push("ratio: 10             # hot extraction ratio hot_water_ml / dose_g (8 - 14)");
    lines.push("water_ml: 240         # final serving water = hot_water_ml + ice_g (omit bypass_ml)");
    lines.push("hot_water_ml: 150     # sum of pours.ml must equal hot_water_ml");
    lines.push("ice_g: 90             # preloaded ice in carafe (40 - 180)");
    lines.push("note: Brief extraction strategy and ice split rationale");
    lines.push("pours:");
    lines.push("  - label: Bloom");
    lines.push("    ml: 40            # 10 - 127 per pour");
    lines.push("    temp_c: 93        # 40 - 95 (96/97 invalid), or RT / BP");
    lines.push("    pattern: spiral   # spiral | circular | center (first pour cannot be center)");
    lines.push("    vibration: none   # none | before | after | both");
    lines.push("    pause_s: 25       # 0 - 60");
    lines.push("    rpm: 90           # 0 when center; one shared value in {60,70,80,90,100,110,120} otherwise");
    lines.push("    flow_ml_s: 3.0    # 3.0 - 3.5 (0.1 step)");
    lines.push("  - label: Main");
    lines.push("    ml: 60");
    lines.push("    temp_c: 92");
    lines.push("    pattern: spiral");
    lines.push("    vibration: none");
    lines.push("    pause_s: 10");
    lines.push("    rpm: 90");
    lines.push("    flow_ml_s: 3.2");
    lines.push("  - label: Finish");
    lines.push("    ml: 50");
    lines.push("    temp_c: 91");
    lines.push("    pattern: circular");
    lines.push("    vibration: none");
    lines.push("    pause_s: 0");
    lines.push("    rpm: 90");
    lines.push("    flow_ml_s: 3.2");
    lines.push("```");
    lines.push("Rules: default Omni Dripper 2; sum(pours.ml) == hot_water_ml == dose_g * ratio; water_ml == hot_water_ml + ice_g; omit bypass_ml; never fabricate roaster cards.");
  } else {
    lines.push("```yaml");
    lines.push("name: Hot Recipe Name");
    lines.push("kind: hot");
    lines.push("dripper: Omni Dripper 2");
    lines.push("dose_g: 15            # integer 5 - 18");
    lines.push("grind: 56             # 35 - 75 (or 0 for pre-ground/xPod)");
    lines.push("ratio: 16             # 12 - 20");
    lines.push("water_ml: 240         # dose_g * ratio");
    lines.push("note: Brief extraction strategy and flavor focus");
    lines.push("pours:");
    lines.push("  - label: Bloom");
    lines.push("    ml: 45            # 10 - 127 per pour");
    lines.push("    temp_c: 93        # 40 - 95 (96/97 invalid), or RT / BP");
    lines.push("    pattern: spiral   # spiral | circular | center (first pour cannot be center)");
    lines.push("    vibration: after  # none | before | after | both");
    lines.push("    pause_s: 30       # 0 - 60");
    lines.push("    rpm: 90           # 0 when center; one shared value in {60,70,80,90,100,110,120} otherwise");
    lines.push("    flow_ml_s: 3.0    # 3.0 - 3.5 (0.1 step)");
    lines.push("  - label: Pour 2");
    lines.push("    ml: 100");
    lines.push("    temp_c: 92");
    lines.push("    pattern: circular");
    lines.push("    vibration: none");
    lines.push("    pause_s: 15");
    lines.push("    rpm: 90");
    lines.push("    flow_ml_s: 3.2");
    lines.push("  - label: Pour 3");
    lines.push("    ml: 95");
    lines.push("    temp_c: 91");
    lines.push("    pattern: spiral");
    lines.push("    vibration: none");
    lines.push("    pause_s: 0");
    lines.push("    rpm: 90");
    lines.push("    flow_ml_s: 3.2");
    lines.push("```");
    lines.push("Rules: default Omni Dripper 2; sum(pours.ml) == water_ml; grind 35-75 (or 0); temp_c 40-95/RT/BP; flow_ml_s 3.0-3.5; pour 1 cannot be center; never fabricate roaster cards.");
  }
  return lines.join("\n");
}

function findUnsafeKey(value: unknown, depth = 0): string | null {
  if (depth > 8 || !value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findUnsafeKey(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (UNSAFE_PAYLOAD_KEYS.has(k.trim().toLowerCase())) {
      return k;
    }
    const hit = findUnsafeKey(v, depth + 1);
    if (hit) return hit;
  }
  return null;
}

function stripYamlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === quote) {
      quote = null;
      continue;
    }
    if (!quote && (ch === '"' || ch === "'")) {
      quote = ch;
      continue;
    }
    if (!quote && ch === "#") {
      if (i === 0 || /\s/.test(line[i - 1]!)) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function parseYamlScalar(raw: string): unknown {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (/^-?\d+(?:\.\d+)?$/.test(s)) {
    return Number(s);
  }
  return s;
}

function splitKeyValue(text: string): [string, string] | null {
  const idx = text.indexOf(":");
  if (idx <= 0) return null;
  const key = text.slice(0, idx).trim();
  if (!key) return null;
  // Ensure ':' is a mapping separator (end of string or followed by whitespace).
  const after = text[idx + 1];
  if (after !== undefined && !/\s/.test(after)) return null;
  const val = text.slice(idx + 1).trim();
  return [key, val];
}

function parseSimpleYamlMapping(input: string): Record<string, unknown> {
  const rawLines = input.replace(/^\uFEFF/, "").split(/\r?\n/);
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let activeListKey: string | null = null;
  let activeListIndent = -1;
  let activeItem: Record<string, unknown> | null = null;

  const assertSafeKey = (key: string) => {
    if (UNSAFE_PAYLOAD_KEYS.has(key.toLowerCase())) {
      throw new Error(`Disallowed field "${key}" in recipe payload`);
    }
  };

  for (let i = 0; i < rawLines.length; i++) {
    const cleaned = stripYamlComment(rawLines[i]!).replace(/\s+$/, "");
    if (!cleaned.trim() || cleaned.trim() === "---" || cleaned.trim() === "...") {
      continue;
    }
    const indent = cleaned.length - cleaned.trimStart().length;
    const body = cleaned.trimStart();

    if (activeListKey && indent > activeListIndent) {
      if (body.startsWith("-")) {
        const rest = body.slice(1).trim();
        const item: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
        if (rest) {
          const kv = splitKeyValue(rest);
          if (!kv) {
            throw new Error(`Line ${i + 1}: invalid list item mapping`);
          }
          assertSafeKey(kv[0]);
          item[kv[0]] = parseYamlScalar(kv[1]);
        }
        const arr = result[activeListKey] as unknown[];
        arr.push(item);
        activeItem = item;
        continue;
      }
      if (!activeItem) {
        throw new Error(`Line ${i + 1}: expected list item starting with '-'`);
      }
      const kv = splitKeyValue(body);
      if (!kv) {
        throw new Error(`Line ${i + 1}: expected 'key: value'`);
      }
      assertSafeKey(kv[0]);
      activeItem[kv[0]] = parseYamlScalar(kv[1]);
      continue;
    }

    activeListKey = null;
    activeListIndent = -1;
    activeItem = null;

    const kv = splitKeyValue(body);
    if (!kv) {
      throw new Error(`Line ${i + 1}: expected 'key: value'`);
    }
    const [key, val] = kv;
    assertSafeKey(key);
    if (val === "") {
      result[key] = [];
      activeListKey = key;
      activeListIndent = indent;
      activeItem = null;
    } else {
      result[key] = parseYamlScalar(val);
    }
  }

  return result;
}

function stripUnitNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const m = value
      .trim()
      .match(/^(-?\d+(?:\.\d+)?)\s*(?:g|ml|°c|c|s|sec|rpm|ml\/s|ml\s*\/\s*s)?$/i);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

function normalizeTemp(value: unknown, allowKeywords: boolean): TempValue | null {
  if (typeof value === "string") {
    const upper = value.trim().toUpperCase();
    if (allowKeywords && (upper === "RT" || upper === "BP")) {
      return upper;
    }
  }
  const n = stripUnitNumber(value);
  if (n != null) return n;
  return null;
}

function normalizeRawRecipe(rawObj: Record<string, unknown>): RecipeContent {
  const rawKind = typeof rawObj.kind === "string" ? rawObj.kind.trim().toLowerCase() : "hot";
  const isTea = rawKind === "tea";
  const kind = isTea ? "tea" : FLASH_ALIASES.has(rawKind) ? "flash-brew" : rawKind;
  const name =
    typeof rawObj.name === "string" && rawObj.name.trim()
      ? rawObj.name.trim()
      : isTea
        ? "Imported tea"
        : "Imported coffee";

  const rawPours = Array.isArray(rawObj.pours) ? rawObj.pours : [];

  if (isTea) {
    const pours: TeaPour[] = rawPours.map((item, idx) => {
      const p = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      const patternRaw = typeof p.pattern === "string" ? p.pattern.trim().toLowerCase() : "center";
      const pattern: PourPattern = VALID_PATTERNS.has(patternRaw as PourPattern)
        ? (patternRaw as PourPattern)
        : "center";
      const temp = normalizeTemp(p.temp_c ?? 90, false);
      return {
        label:
          typeof p.label === "string" && p.label.trim() ? p.label.trim() : `Steep ${idx + 1}`,
        ml: stripUnitNumber(p.ml) ?? 0,
        temp_c: typeof temp === "number" ? temp : 90,
        pattern,
        pause_s: stripUnitNumber(p.pause_s) ?? 20,
        flow_ml_s: stripUnitNumber(p.flow_ml_s) ?? 3.2,
      };
    });
    const out: TeaRecipeContent = {
      name,
      kind: "tea",
      leaf_g: stripUnitNumber(rawObj.leaf_g) ?? 0,
      output_ml_per_steep:
        stripUnitNumber(rawObj.output_ml_per_steep) ??
        (pours[0]?.ml ? pours[0].ml : 0),
      pours,
    };
    return out;
  }

  if (kind !== "hot" && kind !== "flash-brew") {
    throw new Error(`Unsupported recipe kind: ${String(rawObj.kind)}`);
  }

  const pours: CoffeePour[] = rawPours.map((item, idx) => {
    const p = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const patternRaw = typeof p.pattern === "string" ? p.pattern.trim().toLowerCase() : "spiral";
    const pattern: PourPattern = VALID_PATTERNS.has(patternRaw as PourPattern)
      ? (patternRaw as PourPattern)
      : "spiral";
    const vibRaw = typeof p.vibration === "string" ? p.vibration.trim().toLowerCase() : "none";
    const vibration: Vibration = VALID_VIBRATIONS.has(vibRaw as Vibration)
      ? (vibRaw as Vibration)
      : "none";
    const temp = normalizeTemp(p.temp_c ?? 92, true);
    const rpm = stripUnitNumber(p.rpm) ?? (pattern === "center" ? 0 : 90);
    return {
      label:
        typeof p.label === "string" && p.label.trim()
          ? p.label.trim()
          : idx === 0
            ? "Bloom"
            : `Pour ${idx + 1}`,
      ml: stripUnitNumber(p.ml) ?? 0,
      temp_c: temp ?? 92,
      pattern,
      vibration,
      pause_s: stripUnitNumber(p.pause_s) ?? (idx === 0 ? 30 : 15),
      rpm: pattern === "center" ? 0 : rpm,
      flow_ml_s: stripUnitNumber(p.flow_ml_s) ?? 3.2,
    };
  });

  const doseG = stripUnitNumber(rawObj.dose_g) ?? 0;
  const pourSum = pours.reduce((acc, p) => acc + (Number.isFinite(p.ml) ? p.ml : 0), 0);
  const iceG = stripUnitNumber(rawObj.ice_g);
  const bypassMl = stripUnitNumber(rawObj.bypass_ml);
  const hotWaterMl =
    stripUnitNumber(rawObj.hot_water_ml) ?? (kind === "flash-brew" && pourSum > 0 ? pourSum : null);
  const waterMl =
    stripUnitNumber(rawObj.water_ml) ??
    (kind === "flash-brew"
      ? (hotWaterMl ?? pourSum) + (iceG ?? 0) + (bypassMl ?? 0)
      : pourSum);
  const ratio =
    stripUnitNumber(rawObj.ratio) ??
    (doseG > 0 && waterMl > 0 ? Math.round((waterMl / doseG) * 10) / 10 : 0);

  const out: CoffeeRecipeContent = {
    name,
    kind,
    dripper:
      typeof rawObj.dripper === "string" && rawObj.dripper.trim()
        ? rawObj.dripper.trim()
        : "Omni Dripper 2",
    dose_g: doseG,
    grind: stripUnitNumber(rawObj.grind) ?? 55,
    ratio,
    water_ml: waterMl,
    pours,
  };
  if (hotWaterMl != null) out.hot_water_ml = hotWaterMl;
  if (iceG != null) out.ice_g = iceG;
  if (bypassMl != null) out.bypass_ml = bypassMl;
  const bypassTemp =
    rawObj.bypass_temp_c != null ? normalizeTemp(rawObj.bypass_temp_c, true) : null;
  if (bypassTemp != null) out.bypass_temp_c = bypassTemp;
  if (typeof rawObj.time === "string" && rawObj.time.trim()) out.time = rawObj.time.trim();
  if (typeof rawObj.note === "string" && rawObj.note.trim()) out.note = rawObj.note.trim();
  return out;
}

export function extractRecipeSummary(content: RecipeContent): ParsedRecipeSummary {
  const totalPourMl = content.pours.reduce(
    (sum, p) => sum + (Number.isFinite(Number(p.ml)) ? Number(p.ml) : 0),
    0,
  );
  if (isCoffeeContent(content)) {
    return {
      kind: content.kind,
      storageKind: "coffee",
      name: content.name,
      dripper: content.dripper ?? "Omni Dripper 2",
      doseOrLeafG: Number(content.dose_g) || 0,
      waterOrSteepMl: Number(content.water_ml) || totalPourMl,
      grind: Number(content.grind),
      ratio: Number(content.ratio) || null,
      iceG: content.ice_g != null ? Number(content.ice_g) : null,
      hotWaterMl: content.hot_water_ml != null ? Number(content.hot_water_ml) : null,
      bypassMl: content.bypass_ml != null ? Number(content.bypass_ml) : null,
      pourCount: content.pours.length,
      totalPourMl,
    };
  }
  return {
    kind: "tea",
    storageKind: "tea",
    name: content.name,
    dripper: null,
    doseOrLeafG: Number(content.leaf_g) || 0,
    waterOrSteepMl: Number(content.output_ml_per_steep) || totalPourMl,
    grind: null,
    ratio: null,
    iceG: null,
    hotWaterMl: null,
    bypassMl: null,
    pourCount: content.pours.length,
    totalPourMl,
  };
}

/**
 * Strip optional surrounding markdown code fence (```yaml ... ``` or ```json ... ```).
 */
export function unwrapCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:ya?ml|json)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  return match ? match[1]!.trim() : trimmed;
}

export function parseRecipePasteBasic(raw: string): BasicParseResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "Empty recipe input" };
  }
  const bytes = getUtf8ByteLength(raw);
  if (bytes > MAX_PASTE_BYTES) {
    return {
      ok: false,
      error: `Input exceeds ${MAX_PASTE_BYTES.toLocaleString()} UTF-8 bytes (${bytes.toLocaleString()} bytes)`,
    };
  }

  const text = unwrapCodeFence(trimmed);
  let parsed: unknown;
  let sourceFormat: "json" | "yaml" = "yaml";

  if (text.startsWith("{") || text.startsWith("[")) {
    sourceFormat = "json";
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      return {
        ok: false,
        error: `Invalid JSON: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  } else {
    sourceFormat = "yaml";
    try {
      parsed = parseSimpleYamlMapping(text);
    } catch (e) {
      return {
        ok: false,
        error: `Invalid YAML: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Recipe payload must be a YAML or JSON object" };
  }

  const unsafeKey = findUnsafeKey(parsed);
  if (unsafeKey) {
    return {
      ok: false,
      error: `Disallowed local path/prototype field: ${unsafeKey}`,
    };
  }

  let normalized: RecipeContent;
  try {
    normalized = normalizeRawRecipe(parsed as Record<string, unknown>);
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }

  const checked = validateLocalContent(normalized);
  if (!checked.valid) {
    return { ok: false, error: checked.message };
  }

  return {
    ok: true,
    content: checked.content,
    summary: extractRecipeSummary(checked.content),
    sourceFormat,
  };
}

export const SAMPLE_COFFEE_YAML = `name: Ethiopia Yirgacheffe Washed
kind: hot
dripper: Omni Dripper 2
dose_g: 15
grind: 58
ratio: 16
water_ml: 240
note: Clean jasmine aroma, bright citrus acidity, silky finish.
pours:
  - label: Bloom
    ml: 45
    temp_c: 93
    pattern: spiral
    vibration: after
    pause_s: 30
    rpm: 90
    flow_ml_s: 3.2
  - label: Pour 2
    ml: 100
    temp_c: 92
    pattern: circular
    vibration: none
    pause_s: 15
    rpm: 90
    flow_ml_s: 3.2
  - label: Pour 3
    ml: 95
    temp_c: 90
    pattern: spiral
    vibration: none
    pause_s: 20
    rpm: 90
    flow_ml_s: 3.0
`;

export const SAMPLE_FLASH_YAML = `name: Kenyan Flash-Brew Iced
kind: flash-brew
dripper: Omni Dripper 2
dose_g: 15
grind: 52
ratio: 10
water_ml: 240
hot_water_ml: 150
ice_g: 90
note: Crisp blackcurrant sweetness locked over clear ice.
pours:
  - label: Bloom
    ml: 40
    temp_c: 93
    pattern: spiral
    vibration: none
    pause_s: 25
    rpm: 90
    flow_ml_s: 3.0
  - label: Main
    ml: 60
    temp_c: 92
    pattern: spiral
    vibration: none
    pause_s: 10
    rpm: 90
    flow_ml_s: 3.2
  - label: Finish
    ml: 50
    temp_c: 91
    pattern: circular
    vibration: none
    pause_s: 0
    rpm: 90
    flow_ml_s: 3.2
`;

export const SAMPLE_TEA_YAML = `name: Alishan High Mountain Oolong
kind: tea
leaf_g: 4
output_ml_per_steep: 120
pours:
  - label: Steep 1
    ml: 90
    temp_c: 92
    pattern: center
    pause_s: 20
    flow_ml_s: 3.5
`;
