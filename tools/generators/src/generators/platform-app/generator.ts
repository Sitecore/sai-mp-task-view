import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

import type { Tree } from "@nx/devkit";
import {
  addProjectConfiguration,
  formatFiles,
  generateFiles,
  names,
  offsetFromRoot,
  readProjectConfiguration,
  updateProjectConfiguration,
} from "@nx/devkit";
import { createTwoFilesPatch } from "diff";
import * as fs from "fs";
import * as yaml from "js-yaml";
import * as path from "path";
import prettier from "prettier";

import type { PlatformAppGeneratorSchema } from "./schema";

const require = createRequire(__filename);
// ejs is a transitive dependency of @nx/devkit (used by generateFiles).
const ejs = require("ejs") as typeof import("ejs");

// ── Types ────────────────────────────────────────────────────────────────────

interface AuthBlock {
  type: "oauth2-refresh" | "oauth2-static" | "oauth1" | "api-key";
  oauth2?: {
    authorizeUrl: string;
    tokenUrl: string;
    scopes?: string[];
    /** e.g. `", "` for Wrike (comma-separated scopes in one param). */
    scopeSeparator?: string;
    rotatingRefreshToken?: boolean;
    extraParams?: Record<string, string>;
    tokenEndpointAuthMethod?: "client_secret_post" | "client_secret_basic";
    /** True when the OAuth token response contains a `host` field for data-centre routing (e.g. Wrike). */
    hasDynamicHost?: boolean;
    /** Platform endpoint to call after token exchange to resolve the user ID (path only, host prepended from token). */
    postAuthProfileEndpoint?: string;
    /** JSONPath-style string to extract the user ID from the profile response (e.g. "data[0].id"). */
    postAuthIdPath?: string;
    /** Endpoint to call on disconnect to revoke the access token (full URL, POST with bearer auth). */
    revokeEndpoint?: string;
  };
  oauth1?: {
    requestTokenUrl: string;
    authorizeUrl: string;
    accessTokenUrl: string;
    signatureMethod: string;
  };
}

interface CapabilityMatrix {
  extends?: string;
  platform: {
    name: string;
    displayName: string;
    connectionTitle?: string;
    connectionDescription?: string;
  };
  capabilities: {
    hasIssueTypes?: boolean;
    hasPriorities?: boolean;
    hasAssignees?: boolean;
    hasDueDate?: boolean;
    hasParentIssue?: boolean;
    hasAttachments?: boolean;
    hasComments?: boolean;
    hasCommentReplies?: boolean;
    hasSubtasks?: boolean;
    hasStatusTransitions?: boolean;
    workflowScopedStatusSelection?: boolean;
    hasAiWorkBreakdown?: boolean;
    richTextFormat?: "adf" | "markdown" | "plain";
    dueDateDisplay?: "date" | "datetime";
    apiStyle?: "rest" | "graphql";
    hasSites?: boolean;
    hasSetupWizard?: boolean;
  };
  setup?: {
    scopeLevels: Array<{
      id: string;
      label: string;
      listSource: string;
      parentLevelId?: string;
      isTaskListScope?: boolean;
    }>;
    taskListScopeLevelId: string;
    externalResourceMappings?: boolean;
  };
  e2e?: {
    enabled?: boolean;
    /** When true, scenario files include full Playwright flows; otherwise stubs call scenarioNotImplemented(). */
    concreteImpl?: boolean;
  };
  auth?: AuthBlock;
}

interface ValidationError {
  path: string;
  message: string;
}

// ── YAML validation ───────────────────────────────────────────────────────────

function validateCapabilityMatrix(
  raw: unknown,
  opts: { requirePlatform?: boolean; workspaceRoot?: string } = {},
): ValidationError[] {
  const { requirePlatform = true, workspaceRoot } = opts;
  const errors: ValidationError[] = [];

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push({ path: "(root)", message: "YAML must be a mapping object" });
    return errors;
  }

  const obj = raw as Record<string, unknown>;

  // platform section — required for concrete platform YAMLs, optional for base/defaults files
  if (!obj["platform"] || typeof obj["platform"] !== "object" || Array.isArray(obj["platform"])) {
    if (requirePlatform) {
      errors.push({ path: "platform", message: "Required mapping is missing" });
    }
  } else {
    const p = obj["platform"] as Record<string, unknown>;
    if (!p["name"] || typeof p["name"] !== "string" || p["name"].trim() === "") {
      errors.push({ path: "platform.name", message: "Required non-empty string" });
    } else if (!/^[a-z][a-z0-9-]*$/.test(p["name"])) {
      errors.push({
        path: "platform.name",
        message: `Must be lowercase kebab-case (e.g. "jira", "my-platform"), got: "${p["name"]}"`,
      });
    }
    if (
      !p["displayName"] ||
      typeof p["displayName"] !== "string" ||
      p["displayName"].trim() === ""
    ) {
      errors.push({ path: "platform.displayName", message: "Required non-empty string" });
    }
    for (const key of ["connectionTitle", "connectionDescription"]) {
      if (key in p && typeof p[key] !== "string") {
        errors.push({ path: `platform.${key}`, message: "Must be a string if provided" });
      }
    }
  }

  // capabilities section
  if (
    !obj["capabilities"] ||
    typeof obj["capabilities"] !== "object" ||
    Array.isArray(obj["capabilities"])
  ) {
    errors.push({ path: "capabilities", message: "Required mapping is missing" });
  } else {
    const caps = obj["capabilities"] as Record<string, unknown>;
    // Load all known flags dynamically so new flags added via add-capability.js
    // are validated without requiring a manual update here.
    const flagsConfig = workspaceRoot ? loadCapabilityFlags(workspaceRoot) : null;
    const boolFlags: readonly string[] = flagsConfig
      ? [...flagsConfig.providerFlags, ...flagsConfig.routeFlags]
      : [
          "hasIssueTypes",
          "hasPriorities",
          "hasAssignees",
          "hasDueDate",
          "hasParentIssue",
          "hasAttachments",
          "hasComments",
          "hasSubtasks",
          "hasStatusTransitions",
          "hasAiWorkBreakdown",
          "hasSites",
        ];

    for (const flag of boolFlags) {
      if (flag in caps && typeof caps[flag] !== "boolean") {
        errors.push({
          path: `capabilities.${flag}`,
          message: `Must be a boolean (true or false), got: ${JSON.stringify(caps[flag])}`,
        });
      }
    }

    if (
      "richTextFormat" in caps &&
      !["adf", "html", "markdown", "plain"].includes(caps["richTextFormat"] as string)
    ) {
      errors.push({
        path: "capabilities.richTextFormat",
        message: `Must be one of "adf" | "html" | "markdown" | "plain", got: ${JSON.stringify(caps["richTextFormat"])}`,
      });
    }

    if (
      "dueDateDisplay" in caps &&
      !["date", "datetime"].includes(caps["dueDateDisplay"] as string)
    ) {
      errors.push({
        path: "capabilities.dueDateDisplay",
        message: `Must be one of "date" | "datetime", got: ${JSON.stringify(caps["dueDateDisplay"])}`,
      });
    }

    if ("apiStyle" in caps && !["rest", "graphql"].includes(caps["apiStyle"] as string)) {
      errors.push({
        path: "capabilities.apiStyle",
        message: `Must be one of "rest" | "graphql", got: ${JSON.stringify(caps["apiStyle"])}`,
      });
    }

    if (caps["hasSetupWizard"] === true && !obj["setup"]) {
      errors.push({
        path: "setup",
        message: "Required when capabilities.hasSetupWizard is true",
      });
    }
  }

  // setup block (optional — validated when present)
  if (obj["setup"] != null) {
    const capsObj =
      obj["capabilities"] &&
      typeof obj["capabilities"] === "object" &&
      !Array.isArray(obj["capabilities"])
        ? (obj["capabilities"] as Record<string, unknown>)
        : {};
    if (capsObj["hasSetupWizard"] !== true) {
      errors.push({
        path: "capabilities.hasSetupWizard",
        message: "Must be true when setup block is present",
      });
    }
    const setup = obj["setup"] as Record<string, unknown>;
    const validListSources = ["sites", "projects", "folders", "boards", "workspaces"];

    if (!Array.isArray(setup["scopeLevels"]) || setup["scopeLevels"].length === 0) {
      errors.push({
        path: "setup.scopeLevels",
        message: "Required non-empty array when setup block is present",
      });
    } else {
      const levels = setup["scopeLevels"] as unknown[];
      const levelIds = new Set<string>();

      for (let i = 0; i < levels.length; i++) {
        const level = levels[i];
        const path = `setup.scopeLevels[${i}]`;
        if (!level || typeof level !== "object" || Array.isArray(level)) {
          errors.push({ path, message: "Must be a mapping object" });
          continue;
        }
        const l = level as Record<string, unknown>;
        for (const key of ["id", "label", "listSource"]) {
          if (!l[key] || typeof l[key] !== "string") {
            errors.push({ path: `${path}.${key}`, message: "Required non-empty string" });
          }
        }
        if (typeof l["id"] === "string") {
          if (levelIds.has(l["id"])) {
            errors.push({ path: `${path}.id`, message: `Duplicate level id: "${l["id"]}"` });
          }
          levelIds.add(l["id"]);
        }
        if (
          "listSource" in l &&
          typeof l["listSource"] === "string" &&
          !validListSources.includes(l["listSource"])
        ) {
          errors.push({
            path: `${path}.listSource`,
            message: `Must be one of: ${validListSources.join(" | ")}`,
          });
        }
        if ("parentLevelId" in l && typeof l["parentLevelId"] !== "string") {
          errors.push({ path: `${path}.parentLevelId`, message: "Must be a string if provided" });
        }
        if ("isTaskListScope" in l && typeof l["isTaskListScope"] !== "boolean") {
          errors.push({
            path: `${path}.isTaskListScope`,
            message: "Must be a boolean if provided",
          });
        }
      }
    }

    if (!setup["taskListScopeLevelId"] || typeof setup["taskListScopeLevelId"] !== "string") {
      errors.push({
        path: "setup.taskListScopeLevelId",
        message: "Required non-empty string when setup block is present",
      });
    } else if (Array.isArray(setup["scopeLevels"])) {
      const taskListId = setup["taskListScopeLevelId"] as string;
      const levelIds = (setup["scopeLevels"] as unknown[])
        .filter((level) => level && typeof level === "object" && !Array.isArray(level))
        .map((level) => (level as Record<string, unknown>)["id"])
        .filter((id): id is string => typeof id === "string");
      if (!levelIds.includes(taskListId)) {
        errors.push({
          path: "setup.taskListScopeLevelId",
          message: `Must match a scopeLevels[].id; got "${taskListId}"`,
        });
      }
    }

    if (
      "externalResourceMappings" in setup &&
      typeof setup["externalResourceMappings"] !== "boolean"
    ) {
      errors.push({
        path: "setup.externalResourceMappings",
        message: "Must be a boolean if provided",
      });
    }
  }

  if ("e2e" in obj) {
    const e2e = obj["e2e"];
    if (!e2e || typeof e2e !== "object" || Array.isArray(e2e)) {
      errors.push({ path: "e2e", message: "Must be a mapping object when present" });
    } else {
      const e2eRecord = e2e as Record<string, unknown>;
      if ("enabled" in e2e && typeof e2eRecord["enabled"] !== "boolean") {
        errors.push({
          path: "e2e.enabled",
          message: `Must be a boolean (true or false), got: ${JSON.stringify(e2eRecord["enabled"])}`,
        });
      }
      if ("concreteImpl" in e2e && typeof e2eRecord["concreteImpl"] !== "boolean") {
        errors.push({
          path: "e2e.concreteImpl",
          message: `Must be a boolean (true or false), got: ${JSON.stringify(e2eRecord["concreteImpl"])}`,
        });
      }
    }
  }

  // auth block (optional — validated when present)
  if (obj["auth"] != null) {
    const auth = obj["auth"] as Record<string, unknown>;
    const validAuthTypes = ["oauth2-refresh", "oauth2-static", "oauth1", "api-key"];
    const authType = auth["type"];

    if (!authType || !validAuthTypes.includes(authType as string)) {
      errors.push({
        path: "auth.type",
        message: `Required. Must be one of: ${validAuthTypes.join(" | ")}`,
      });
    } else if (authType === "oauth2-refresh" || authType === "oauth2-static") {
      const o2 = auth["oauth2"] as Record<string, unknown> | undefined;
      if (!o2 || typeof o2 !== "object") {
        errors.push({ path: "auth.oauth2", message: `Required when auth.type is "${authType}"` });
      } else {
        for (const key of ["authorizeUrl", "tokenUrl"]) {
          if (!o2[key] || typeof o2[key] !== "string") {
            errors.push({ path: `auth.oauth2.${key}`, message: "Required non-empty string" });
          }
        }
        if (!Array.isArray(o2["scopes"])) {
          errors.push({ path: "auth.oauth2.scopes", message: "Must be an array of strings" });
        }
      }
    } else if (authType === "oauth1") {
      const o1 = auth["oauth1"] as Record<string, unknown> | undefined;
      if (!o1 || typeof o1 !== "object") {
        errors.push({ path: "auth.oauth1", message: 'Required when auth.type is "oauth1"' });
      } else {
        for (const key of [
          "requestTokenUrl",
          "authorizeUrl",
          "accessTokenUrl",
          "signatureMethod",
        ]) {
          if (!o1[key] || typeof o1[key] !== "string") {
            errors.push({ path: `auth.oauth1.${key}`, message: "Required non-empty string" });
          }
        }
      }
    }
  }

  return errors;
}

// ── YAML inheritance resolution ───────────────────────────────────────────────

/**
 * Loads a YAML file, resolves `extends`, and returns a merged CapabilityMatrix.
 * The derived YAML's platform/capabilities fields win over the base.
 *
 * Extend key accepts paths relative to the workspace root OR a bare name that
 * resolves to `capabilities/<name>.yaml` (e.g. `extends: base`).
 */
function loadAndResolveMatrix(
  yamlPath: string,
  workspaceRoot: string,
  isBase = false,
): CapabilityMatrix {
  const rawYaml = fs.readFileSync(yamlPath, "utf-8");
  const raw = yaml.load(rawYaml) as CapabilityMatrix & { extends?: string };

  // Base/defaults files (loaded via `extends:`) are not required to have a platform section.
  const errors = validateCapabilityMatrix(raw, { requirePlatform: !isBase, workspaceRoot });
  if (errors.length > 0) {
    const lines = errors.map((e) => `  ${e.path}: ${e.message}`).join("\n");
    throw new Error(
      `YAML validation failed: ${path.relative(workspaceRoot, yamlPath)}\n\n${lines}\n`,
    );
  }

  if (!raw.extends) return raw;

  // Resolve base YAML path
  const baseName = raw.extends;
  const basePath = path.isAbsolute(baseName)
    ? baseName
    : /[/\\]/.test(baseName)
      ? path.resolve(workspaceRoot, baseName)
      : path.join(workspaceRoot, "capabilities", `${baseName}.yaml`);

  if (!fs.existsSync(basePath)) {
    throw new Error(
      `extends: "${baseName}" resolved to "${basePath}" but the file does not exist.`,
    );
  }

  const base = loadAndResolveMatrix(basePath, workspaceRoot, true);

  // Deep merge: base caps first, derived caps win; platform/auth/e2e are fully from derived if present
  return {
    platform: raw.platform,
    capabilities: { ...base.capabilities, ...raw.capabilities },
    setup: raw.setup ?? base.setup,
    // auth block is taken wholesale from derived; no sub-key merging
    auth: raw.auth ?? base.auth,
    e2e: raw.e2e ?? base.e2e,
  };
}

// ── Diff reporter ─────────────────────────────────────────────────────────────

const TEXT_FILE_FOR_PATCH = /\.(tsx?|jsx?|css|cjs|mjs|json|md|ya?ml)$/i;

function fileChangeContentToString(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Buffer.isBuffer(content)) return content.toString("utf-8");
  return String(content);
}

function trimPatchOutput(patch: string, maxLines: number): string {
  const lines = patch.split("\n");
  if (lines.length <= maxLines) return patch;
  const omitted = lines.length - maxLines;
  return `${lines.slice(0, maxLines).join("\n")}\n\n... (${omitted} more lines omitted)\n`;
}

const normalizeEol = (s: string) => s.replace(/\r\n/g, "\n");

/** Same Prettier pass as the capabilities-provider sync check so diffs are not formatting noise. */
async function formatLikeCapabilitiesProvider(absPath: string, source: string): Promise<string> {
  if (!source) return "";
  try {
    return normalizeEol(await prettier.format(source, { filepath: absPath, parser: "typescript" }));
  } catch {
    return normalizeEol(source);
  }
}

function changeMatchesProjectRoots(changePath: string, projectRoots: string[]): boolean {
  return projectRoots.some((root) => changePath === root || changePath.startsWith(`${root}/`));
}

async function printDiff(tree: Tree, projectRoots: string[]): Promise<void> {
  const changes = tree.listChanges();

  const appChanges = changes.filter((c) => changeMatchesProjectRoots(c.path, projectRoots));

  if (appChanges.length === 0) {
    console.log("\n[dry-run] No changes detected.\n");
    return;
  }

  const created = appChanges.filter((c) => c.type === "CREATE");
  const updated = appChanges.filter((c) => c.type === "UPDATE");
  const deleted = appChanges.filter((c) => c.type === "DELETE");

  const symbol = { CREATE: "+", UPDATE: "~", DELETE: "-" } as const;
  const label = { CREATE: "create", UPDATE: "update", DELETE: "delete" } as const;

  console.log(`\n[dry-run] Changes that would be made:\n`);

  for (const change of [...created, ...updated, ...deleted]) {
    const s = symbol[change.type];
    const l = label[change.type];
    console.log(`  ${s} ${l.padEnd(7)}  ${change.path}`);
  }

  const parts: string[] = [];
  if (created.length) parts.push(`${created.length} to create`);
  if (updated.length) parts.push(`${updated.length} to update`);
  if (deleted.length) parts.push(`${deleted.length} to delete`);

  console.log(`\n  ${"─".repeat(60)}`);
  console.log(`  ${parts.join(" · ")}`);

  const root = tree.root;
  const patchChunks: string[] = [];

  for (const change of updated) {
    if (!TEXT_FILE_FOR_PATCH.test(change.path)) continue;
    const abs = path.join(root, change.path);
    const beforeRaw = fs.existsSync(abs) ? fs.readFileSync(abs, "utf-8") : "";
    const afterRaw = fileChangeContentToString(change.content);
    const usePrettierBothSides = /\.tsx?$/i.test(change.path);
    const [before, after] = usePrettierBothSides
      ? await Promise.all([
          formatLikeCapabilitiesProvider(abs, beforeRaw),
          formatLikeCapabilitiesProvider(abs, afterRaw),
        ])
      : [beforeRaw, afterRaw];
    if (before === after) continue;
    const patch = createTwoFilesPatch(
      change.path + (usePrettierBothSides ? " (formatted)" : " (on disk)"),
      change.path + (usePrettierBothSides ? " (from YAML → generated)" : " (generated)"),
      before,
      after,
      "",
      "",
      { context: 3 },
    );
    const bodyLines = patch.split("\n").filter((ln) => /^[-+]/.test(ln) || ln.startsWith("@@"));
    if (bodyLines.length === 0) continue;
    patchChunks.push(trimPatchOutput(patch, 320));
  }

  for (const change of created) {
    if (!TEXT_FILE_FOR_PATCH.test(change.path)) continue;
    const after = fileChangeContentToString(change.content);
    const patch = createTwoFilesPatch("/dev/null", change.path + " (new)", "", after, "", "", {
      context: 3,
    });
    const bodyLines = patch.split("\n").filter((ln) => /^[-+]/.test(ln) || ln.startsWith("@@"));
    if (bodyLines.length === 0) continue;
    patchChunks.push(trimPatchOutput(patch, 320));
  }

  for (const change of deleted) {
    if (!TEXT_FILE_FOR_PATCH.test(change.path)) continue;
    const abs = path.join(root, change.path);
    const before = fs.existsSync(abs) ? fs.readFileSync(abs, "utf-8") : "";
    const patch = createTwoFilesPatch(change.path + " (on disk)", "/dev/null", before, "", "", "", {
      context: 3,
    });
    const bodyLines = patch.split("\n").filter((ln) => /^[-+]/.test(ln) || ln.startsWith("@@"));
    if (bodyLines.length === 0) continue;
    patchChunks.push(trimPatchOutput(patch, 320));
  }

  if (patchChunks.length > 0) {
    console.log(
      `\n[dry-run] Unified diff(s) (.ts/.tsx compared after Prettier, same rule as sync — not raw file shape):\n`,
    );
    for (const chunk of patchChunks) {
      console.log(chunk.endsWith("\n") ? chunk : `${chunk}\n`);
    }
  }

  console.log(`\nRun without --dry-run to apply these changes.\n`);
}

// ── Capability flags config ───────────────────────────────────────────────────

interface CapabilityFlagsConfig {
  providerFlags: string[];
  routeFlags: string[];
}

/**
 * Loads `capabilities/capability-flags.json` from the workspace root.
 * Falls back to a hardcoded list if the file is absent (e.g. during tests).
 */
function loadCapabilityFlags(workspaceRoot: string): CapabilityFlagsConfig {
  const flagsPath = path.join(workspaceRoot, "capabilities", "capability-flags.json");
  if (fs.existsSync(flagsPath)) {
    return JSON.parse(fs.readFileSync(flagsPath, "utf-8")) as CapabilityFlagsConfig;
  }
  console.warn(
    "[platform-app] capabilities/capability-flags.json not found; using built-in flag list.",
  );
  return {
    providerFlags: [
      "hasIssueTypes",
      "hasPriorities",
      "hasAssignees",
      "hasDueDate",
      "hasParentIssue",
      "hasAttachments",
      "hasComments",
      "hasSubtasks",
      "hasStatusTransitions",
      "hasAiWorkBreakdown",
    ],
    routeFlags: ["hasSites", "hasSetupWizard"],
  };
}

// ── API YAML adapter generation ───────────────────────────────────────────────

interface ApiYamlEntityOp {
  method?: string;
  path?: string;
  queryParams?: Record<string, unknown>;
  requestBody?: Record<string, unknown>;
  response?: { envelope?: string; fields?: Record<string, unknown> };
}

interface ApiYamlEntity {
  platformType?: string;
  requiresResolution?: Array<{ name: string; mapValueType: string }>;
  list?: ApiYamlEntityOp;
  getOne?: ApiYamlEntityOp;
  create?: ApiYamlEntityOp;
  update?: ApiYamlEntityOp;
  delete?: ApiYamlEntityOp;
}

interface ApiYamlInfo {
  apiPath: string;
  hasEnvelope: boolean;
  hasPagination: boolean;
  paginationParam: string;
  /** The query param name that controls page size (e.g. "pageSize"). Used to detect per-entity pagination. */
  paginationSizeParam: string;
  paginationCursorField: string;
  hasEnrichmentTransforms: boolean;
  hasRequiresResolution: boolean;
  entities: Record<string, ApiYamlEntity>;
}

const STANDARD_TRANSFORMS_TS = new Set(["self-array", "comments-array-wrapper", "to-string"]);

/**
 * Parses `capabilities/<platform>.api.yaml` and extracts the minimal set of
 * data needed to generate the HTTP adapter and HttpAdapter interface.
 * Returns null if the file is absent or malformed.
 */
function parseApiYamlInfo(apiYamlPath: string): ApiYamlInfo | null {
  if (!fs.existsSync(apiYamlPath)) return null;
  let raw: Record<string, unknown>;
  try {
    raw = yaml.load(fs.readFileSync(apiYamlPath, "utf-8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;

  // Extract API path segment from the full baseUrl.
  // The service file normalises platformSite to the host only (e.g. "https://api.example.com");
  // this path (e.g. "/api/v4") is appended in the adapter constructor.
  const baseUrl = (raw["baseUrl"] as string | undefined) ?? "";
  let apiPath = "";
  try {
    const url = new URL(baseUrl);
    apiPath = url.pathname.replace(/\/$/, "");
  } catch {
    // baseUrl is not a full URL — leave apiPath empty, developer fills it in
  }

  const entities = (raw["entities"] as Record<string, ApiYamlEntity>) ?? {};
  const pagination = raw["pagination"] as Record<string, string> | undefined;

  const hasEnvelope = Object.values(entities).some(
    (e) => e?.list?.response?.envelope || e?.getOne?.response?.envelope,
  );

  const hasEnrichmentTransforms = Object.values(entities).some((e) => {
    const fields = {
      ...(e?.list?.response?.fields ?? {}),
      ...(e?.getOne?.response?.fields ?? {}),
    } as Record<string, { transform?: string }>;
    return Object.values(fields).some(
      (f) => f?.transform && !STANDARD_TRANSFORMS_TS.has(f.transform),
    );
  });

  const hasRequiresResolution = Object.values(entities).some(
    (e) => Array.isArray(e?.requiresResolution) && e.requiresResolution.length > 0,
  );

  return {
    apiPath,
    hasEnvelope,
    hasPagination: !!pagination,
    paginationParam: pagination?.["requestParam"] ?? "nextPageToken",
    paginationSizeParam: pagination?.["requestSizeParam"] ?? "pageSize",
    paginationCursorField: pagination?.["responseCursorField"] ?? "nextPageToken",
    hasEnrichmentTransforms,
    hasRequiresResolution,
    entities,
  };
}

/** Extracts `{paramName}` placeholders from a path template as an array of strings. */
function extractPathParams(pathTemplate: string): string[] {
  return (pathTemplate.match(/\{(\w+)\}/g) ?? []).map((m) => m.slice(1, -1));
}

/** Converts `{paramName}` in a path to `${paramName}` for use in a TS template literal. */
function pathToTemplateLiteral(pathTemplate: string): string {
  return pathTemplate.replace(/\{(\w+)\}/g, "${$1}");
}

function singularizeEntity(name: string): string {
  const map: Record<string, string> = { statuses: "status", assignees: "assignee" };
  if (map[name]) return map[name];
  if (name.endsWith("ies")) return name.slice(0, -3) + "y";
  if (name.endsWith("s") && !name.endsWith("ss")) return name.slice(0, -1);
  return name;
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Axios response interceptor block — keeps adapter errors as PlatformApiError subclasses. */
function genAdapterErrorInterceptorBlock(className: string): string {
  return `
    this.client.interceptors.response.use(
      (response: AxiosResponse) => response,
      async (error: AxiosError) => {
        // Convert all upstream HTTP errors to ${className}ClientError so platformRoute.ts
        // can map them to the correct HTTP status instead of returning 500.
        if (error.response) {
          const status = error.response.status;
          const { message, platformCode } = formatPlatformErrorMessage(error.response.data, status);
          throw new ${className}ClientError(message, status, platformCode);
        }

        throw new ${className}ClientError(
          formatPlatformNetworkErrorMessage(error),
          502,
          "network_error",
        );
      },
    );`;
}

/**
 * Generates the full content of `<className>Adapter.ts` from api.yaml info.
 *
 * Produces real endpoint paths, response envelope unwrapping, and pagination
 * handling. Query param details and payload shapes still need manual work in
 * the types file; those spots are marked with TODO comments.
 */
function genAdapterFromApiYaml(
  info: ApiYamlInfo,
  className: string,
  constantName: string,
  platform: string,
): string {
  const {
    apiPath,
    hasEnvelope,
    hasPagination,
    paginationParam,
    paginationSizeParam,
    paginationCursorField,
    entities,
  } = info;

  const typeImports = new Set<string>();
  const sections: string[] = [];

  for (const [entityName, entity] of Object.entries(entities)) {
    if (!entity) continue;
    const singular = singularizeEntity(entityName);
    const typeName = entity.platformType;

    const entityEnvelope =
      entity.list?.response?.envelope || entity.getOne?.response?.envelope || null;

    const methodLines: string[] = [];

    // ── LIST ────────────────────────────────────────────────────────────────
    if (entity.list?.path) {
      const listPath = entity.list.path;
      const pathParams = extractPathParams(listPath);
      const pathLit = pathToTemplateLiteral(listPath);
      const methodName = `get${cap(entityName)}`;
      const queryParams = (entity.list.queryParams ?? {}) as Record<string, unknown>;
      const hasQueryParams = Object.keys(queryParams).length > 0;
      // Only treat as paginated when THIS entity's queryParams include the page-size param.
      // This prevents non-paginated endpoints (comments, folders, contacts) from getting a
      // fictitious WrikeCommentsPageResponse return type that doesn't exist in the types file.
      const entityIsPaginated = hasPagination && paginationSizeParam in queryParams;

      /** Emit query param key:value pairs as a compact inline object literal. */
      const buildParamsLiteral = (): string => {
        const entries = Object.entries(queryParams)
          .map(([k, v]) => {
            const key = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
            const val = typeof v === "string" ? JSON.stringify(v) : String(v);
            return `${key}: ${val}`;
          })
          .join(", ");
        return `{ ${entries} }`;
      };

      if (entityIsPaginated) {
        const pageType = `${className}${cap(entityName)}PageResponse`;
        typeImports.add(pageType);
        const funcParams = [
          "token: PlatformToken",
          ...pathParams.map((p) => `${p}: string`),
          `${paginationParam}?: string`,
        ].join(", ");
        const resType = entityEnvelope
          ? `${className}Envelope<${typeName ?? "unknown"}> & { ${paginationCursorField}?: string }`
          : `{ ${singular}s: ${typeName ?? "unknown"}[]; ${paginationCursorField}?: string }`;
        const dataAccess = entityEnvelope ? "this.unwrap(res.data)" : `res.data.${singular}s`;
        const staticParamLines = Object.entries(queryParams)
          .map(([k, v]) => {
            const key = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
            const val = typeof v === "string" ? JSON.stringify(v) : String(v);
            return `      ${key}: ${val},`;
          })
          .join("\n");
        methodLines.push(
          `  async ${methodName}(${funcParams}): Promise<${pageType}> {`,
          `    const params: Record<string, unknown> = {`,
          staticParamLines,
          `    };`,
          `    if (${paginationParam}) params[${JSON.stringify(paginationParam)}] = ${paginationParam};`,
          `    const res = await this.client.get<${resType}>(`,
          `      \`${pathLit}\`,`,
          `      { ...this.auth(token), params },`,
          `    );`,
          `    return { ${singular}s: ${dataAccess}, ${paginationCursorField}: res.data.${paginationCursorField} };`,
          `  }`,
        );
      } else {
        const funcParams = ["token: PlatformToken", ...pathParams.map((p) => `${p}: string`)].join(
          ", ",
        );
        const returnType = `${typeName ?? "unknown"}[]`;
        const resType = entityEnvelope
          ? `${className}Envelope<${typeName ?? "unknown"}>`
          : returnType;
        const dataAccess = entityEnvelope ? "this.unwrap(res.data)" : `res.data as ${returnType}`;
        const authArg = hasQueryParams
          ? `{ ...this.auth(token), params: ${buildParamsLiteral()} }`
          : `this.auth(token)`;
        methodLines.push(
          `  async ${methodName}(${funcParams}): Promise<${returnType}> {`,
          `    const res = await this.client.get<${resType}>(`,
          `      \`${pathLit}\`,`,
          `      ${authArg},`,
          `    );`,
          `    return ${dataAccess};`,
          `  }`,
        );
      }
    }

    // ── GET ONE ──────────────────────────────────────────────────────────────
    if (entity.getOne?.path) {
      const getOnePath = entity.getOne.path;
      const pathParams = extractPathParams(getOnePath);
      const pathLit = pathToTemplateLiteral(getOnePath);
      const methodName = `get${cap(singular)}ById`;
      const getOneQueryParams = (entity.getOne.queryParams ?? {}) as Record<string, unknown>;
      const hasGetOneQueryParams = Object.keys(getOneQueryParams).length > 0;
      const funcParams = ["token: PlatformToken", ...pathParams.map((p) => `${p}: string`)].join(
        ", ",
      );
      const getOneEnvelope = entity.getOne?.response?.envelope;
      const resType = getOneEnvelope
        ? `${className}Envelope<${typeName ?? "unknown"}>`
        : `${typeName ?? "unknown"}`;
      const dataAccess = getOneEnvelope
        ? `this.unwrap(res.data)[0]`
        : `res.data as ${typeName ?? "unknown"}`;
      if (hasGetOneQueryParams) {
        const paramsLiteral = Object.entries(getOneQueryParams)
          .map(([k, v]) => {
            const key = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
            const val = typeof v === "string" ? JSON.stringify(v) : String(v);
            return `${key}: ${val}`;
          })
          .join(", ");
        methodLines.push(
          `  async ${methodName}(${funcParams}): Promise<${typeName ?? "unknown"}> {`,
          `    const res = await this.client.get<${resType}>(`,
          `      \`${pathLit}\`,`,
          `      { ...this.auth(token), params: { ${paramsLiteral} } },`,
          `    );`,
          `    return ${dataAccess};`,
          `  }`,
        );
      } else {
        methodLines.push(
          `  async ${methodName}(${funcParams}): Promise<${typeName ?? "unknown"}> {`,
          `    const res = await this.client.get<${resType}>(\`${pathLit}\`, this.auth(token));`,
          `    return ${dataAccess};`,
          `  }`,
        );
      }
    }

    // ── CREATE ───────────────────────────────────────────────────────────────
    if (entity.create?.path) {
      const createPayloadType = `${className}Create${cap(singular)}Payload`;
      typeImports.add(createPayloadType);
      const createPath = entity.create.path;
      const pathParams = extractPathParams(createPath);
      const pathLit = pathToTemplateLiteral(createPath);
      const methodName = `create${cap(singular)}`;
      const httpMethod = (entity.create.method ?? "POST").toLowerCase();
      // If no path params, the parent reference lives in the payload body
      const params =
        pathParams.length > 0
          ? [
              "token: PlatformToken",
              ...pathParams.map((p) => `${p}: string`),
              `payload: ${createPayloadType}`,
            ].join(", ")
          : `token: PlatformToken, payload: ${createPayloadType}`;
      const resType = entityEnvelope
        ? `${className}Envelope<${typeName ?? "unknown"}>`
        : `${typeName ?? "unknown"}`;
      const dataAccess = entityEnvelope
        ? "this.unwrap(res.data)[0]"
        : `res.data as ${typeName ?? "unknown"}`;
      const pathArg = pathParams.length > 0 ? `\`${pathLit}\`` : `"${createPath}"`;
      methodLines.push(
        `  async ${methodName}(${params}): Promise<${typeName ?? "unknown"}> {`,
        `    const res = await this.client.${httpMethod}<${resType}>(${pathArg}, payload, this.auth(token));`,
        `    return ${dataAccess};`,
        `  }`,
      );
    }

    // ── UPDATE ───────────────────────────────────────────────────────────────
    if (entity.update?.path) {
      const updatePayloadType = `${className}Update${cap(singular)}Payload`;
      typeImports.add(updatePayloadType);
      const updatePath = entity.update.path;
      const pathParams = extractPathParams(updatePath);
      const pathLit = pathToTemplateLiteral(updatePath);
      const methodName = `update${cap(singular)}`;
      const httpMethod = (entity.update.method ?? "PUT").toLowerCase();
      const params = [
        "token: PlatformToken",
        ...pathParams.map((p) => `${p}: string`),
        `payload: ${updatePayloadType}`,
      ].join(", ");
      const resType = entityEnvelope
        ? `${className}Envelope<${typeName ?? "unknown"}>`
        : `${typeName ?? "unknown"}`;
      const dataAccess = entityEnvelope
        ? "this.unwrap(res.data)[0]"
        : `res.data as ${typeName ?? "unknown"}`;
      methodLines.push(
        `  async ${methodName}(${params}): Promise<${typeName ?? "unknown"}> {`,
        `    const res = await this.client.${httpMethod}<${resType}>(\`${pathLit}\`, payload, this.auth(token));`,
        `    return ${dataAccess};`,
        `  }`,
      );
    }

    // ── DELETE ───────────────────────────────────────────────────────────────
    if (entity.delete?.path) {
      const deletePath = entity.delete.path;
      const pathParams = extractPathParams(deletePath);
      const pathLit = pathToTemplateLiteral(deletePath);
      const methodName = `delete${cap(singular)}`;
      const params = ["token: PlatformToken", ...pathParams.map((p) => `${p}: string`)].join(", ");
      methodLines.push(
        `  async ${methodName}(${params}): Promise<void> {`,
        `    await this.client.delete(\`${pathLit}\`, this.auth(token));`,
        `  }`,
      );
    }

    if (methodLines.length > 0) {
      if (typeName) typeImports.add(typeName);
      sections.push(
        `  // ── ${cap(entityName)} ${"─".repeat(Math.max(0, 72 - cap(entityName).length))}`,
        "",
        methodLines.filter((l) => l !== "").join("\n"),
      );
    }
  }

  // Always include refreshToken
  sections.push(
    `  // ── Auth ${"─".repeat(65)}`,
    "",
    [
      `  async refreshToken(token: PlatformToken): Promise<PlatformToken> {`,
      `    // TODO: exchange token.refreshToken via the platform's token endpoint`,
      `    void token;`,
      `    throw new Error("${className}Adapter.refreshToken not implemented");`,
      `  }`,
    ].join("\n"),
  );

  const cleanImports = [...typeImports]
    .filter((t) => /^[A-Za-z]\w*$/.test(t))
    .sort()
    .map((t) => `  ${t},`)
    .join("\n");

  const envelopeBlock = hasEnvelope
    ? `\n/** All ${platform} responses wrap results in a { data: T[] } envelope. */\ninterface ${className}Envelope<T> {\n  data: T[];\n}\n`
    : "";

  const unwrapMethod = hasEnvelope
    ? `\n  private unwrap<T>(envelope: ${className}Envelope<T>): T[] {\n    return envelope.data;\n  }\n`
    : "";

  const apiPathComment = apiPath
    ? `// Extracted from capabilities/${platform}.api.yaml → baseUrl.\n// The ${platform}Service.ts normalises platformSite to the host; this segment is appended.`
    : `// TODO: Set the API base path (e.g. "/api/v4"). See capabilities/${platform}.api.yaml → baseUrl.`;

  return `import type { PlatformToken } from "@mp/task-core";
import axios, { type AxiosError, type AxiosInstance, type AxiosResponse } from "axios";

import { ${className}ClientError } from "@/exceptions/${platform}Errors";
import {
  formatPlatformErrorMessage,
  formatPlatformNetworkErrorMessage,
} from "@/lib/extractPlatformError";
import type { ${className}HttpAdapter } from "@/platforms/${platform}/${className}HttpAdapter";
import type {
${cleanImports}
} from "@/types/${platform}";
${envelopeBlock}
${apiPathComment}
const ${constantName}_API_PATH = "${apiPath}";

/**
 * ${className} raw HTTP adapter.
 *
 * Owns all API communication: request construction, auth headers, response
 * unwrapping. Returns platform-native shapes from src/types/${platform}.ts —
 * never @mp/task-core types. Consumed by ${className}ServiceAdapter.
 *
 * Generated from capabilities/${platform}.api.yaml.
 * Review src/types/${platform}.ts and fill in query param details before shipping.
 */
export class ${className}Adapter implements ${className}HttpAdapter {
  private readonly client: AxiosInstance;

  constructor(baseUrl: string) {
    this.client = axios.create({ baseURL: \`\${baseUrl}\${${constantName}_API_PATH}\` });${genAdapterErrorInterceptorBlock(className)}
  }

  private auth(token: PlatformToken) {
    return { headers: { Authorization: \`Bearer \${token.accessToken}\` } };
  }
${unwrapMethod}
${sections.join("\n\n")}
}
`;
}

/**
 * Generates the full content of `<className>HttpAdapter.ts` from api.yaml info.
 * Produces a typed interface that mirrors every method on the concrete adapter.
 */
function genHttpAdapterFromApiYaml(info: ApiYamlInfo, className: string, platform: string): string {
  const { hasPagination, paginationParam, paginationSizeParam, paginationCursorField, entities } =
    info;
  const typeImports = new Set<string>();
  const methodSigs: string[] = [];

  for (const [entityName, entity] of Object.entries(entities)) {
    if (!entity) continue;
    const singular = singularizeEntity(entityName);
    const typeName = entity.platformType;
    const prevSigCount = methodSigs.length;

    if (entity.list?.path) {
      const pathParams = extractPathParams(entity.list.path);
      const methodName = `get${cap(entityName)}`;
      const listQueryParams = (entity.list.queryParams ?? {}) as Record<string, unknown>;
      const entityIsPaginated = hasPagination && paginationSizeParam in listQueryParams;
      if (entityIsPaginated) {
        const pageType = `${className}${cap(entityName)}PageResponse`;
        typeImports.add(pageType);
        const params = [
          "token: PlatformToken",
          ...pathParams.map((p) => `${p}: string`),
          `${paginationParam}?: string`,
        ].join(", ");
        methodSigs.push(`  ${methodName}(${params}): Promise<${pageType}>;`);
      } else {
        const params = ["token: PlatformToken", ...pathParams.map((p) => `${p}: string`)].join(
          ", ",
        );
        methodSigs.push(`  ${methodName}(${params}): Promise<${typeName ?? "unknown"}[]>;`);
      }
    }
    if (entity.getOne?.path) {
      const pathParams = extractPathParams(entity.getOne.path);
      const params = ["token: PlatformToken", ...pathParams.map((p) => `${p}: string`)].join(", ");
      methodSigs.push(`  get${cap(singular)}ById(${params}): Promise<${typeName ?? "unknown"}>;`);
    }
    if (entity.create?.path) {
      const createPayloadType = `${className}Create${cap(singular)}Payload`;
      typeImports.add(createPayloadType);
      const pathParams = extractPathParams(entity.create.path);
      const params =
        pathParams.length > 0
          ? [
              "token: PlatformToken",
              ...pathParams.map((p) => `${p}: string`),
              `payload: ${createPayloadType}`,
            ].join(", ")
          : `token: PlatformToken, payload: ${createPayloadType}`;
      methodSigs.push(`  create${cap(singular)}(${params}): Promise<${typeName ?? "unknown"}>;`);
    }
    if (entity.update?.path) {
      const updatePayloadType = `${className}Update${cap(singular)}Payload`;
      typeImports.add(updatePayloadType);
      const pathParams = extractPathParams(entity.update.path);
      const params = [
        "token: PlatformToken",
        ...pathParams.map((p) => `${p}: string`),
        `payload: ${updatePayloadType}`,
      ].join(", ");
      methodSigs.push(`  update${cap(singular)}(${params}): Promise<${typeName ?? "unknown"}>;`);
    }
    if (entity.delete?.path) {
      const pathParams = extractPathParams(entity.delete.path);
      const params = ["token: PlatformToken", ...pathParams.map((p) => `${p}: string`)].join(", ");
      methodSigs.push(`  delete${cap(singular)}(${params}): Promise<void>;`);
    }
    if (methodSigs.length > prevSigCount && typeName) typeImports.add(typeName);
  }

  // Always include refreshToken
  methodSigs.push(`  refreshToken(token: PlatformToken): Promise<PlatformToken>;`);

  const cleanImports = [...typeImports]
    .filter((t) => /^[A-Za-z]\w*$/.test(t))
    .sort()
    .map((t) => `  ${t},`)
    .join("\n");

  // Suppress unused import warning — paginationCursorField used only in paginated mode
  void paginationCursorField;

  return `import type { PlatformToken } from "@mp/task-core";

import type {
${cleanImports}
} from "@/types/${platform}";

/**
 * ${className} HTTP API contract — generated from capabilities/${platform}.api.yaml.
 * Keep in sync with ${className}Adapter.ts.
 * Replace any remaining stub types in src/types/${platform}.ts before shipping.
 */
export interface ${className}HttpAdapter {
${methodSigs.join("\n")}
}
`;
}

/** Collects unique API field names from list/getOne response field mappings. */
function collectApiFieldNames(entity: ApiYamlEntity | undefined): string[] {
  if (!entity) return ["id"];
  const names = new Set<string>();
  const sources = [entity.list?.response?.fields, entity.getOne?.response?.fields];
  for (const fields of sources) {
    if (!fields || typeof fields !== "object") continue;
    for (const spec of Object.values(fields)) {
      if (!spec || typeof spec !== "object") continue;
      const from = (spec as { from?: string }).from;
      if (typeof from === "string") {
        names.add(from.split(".")[0] ?? from);
      }
    }
  }
  if (!names.size) names.add("id");
  return [...names];
}

/**
 * Infers a TypeScript type string for a single API field based on naming conventions.
 * Explicit `type` annotations in api.yaml always win; this is the fallback.
 */
function tsPropTypeForApiField(field: string): string {
  // String arrays (IDs, references)
  if (
    field.endsWith("Ids") ||
    field === "responsibles" ||
    field === "superTasks" ||
    field === "parentIds" ||
    field === "spaceIds"
  ) {
    return "string[]";
  }
  // Wrike dates nested object
  if (field === "dates") {
    return "{ due?: string; start?: string; duration?: number; type?: string }";
  }
  // Boolean flags (has*, is*, deleted, hidden, standard, active)
  if (
    field.startsWith("has") ||
    field.startsWith("is") ||
    field === "deleted" ||
    field === "hidden" ||
    field === "standard" ||
    field === "active"
  ) {
    return "boolean";
  }
  // Numeric fields
  if (
    field === "attachmentCount" ||
    field === "duration" ||
    field.endsWith("Count") ||
    field.endsWith("Size")
  ) {
    return "number";
  }
  // String ID fields (single reference — ends with "Id", equals "id", or specific patterns)
  if (
    field === "id" ||
    field === "accountId" ||
    field === "taskId" ||
    field === "parentId" ||
    field === "commentId" ||
    (field.endsWith("Id") && !field.endsWith("Ids"))
  ) {
    return "string";
  }
  // String date fields
  if (
    field.endsWith("Date") ||
    field.endsWith("At") ||
    field.endsWith("date") ||
    field === "expiry"
  ) {
    return "string";
  }
  // Common string fields by exact name
  const stringFields = new Set([
    "description",
    "title",
    "summary",
    "text",
    "name",
    "key",
    "url",
    "avatarUrl",
    "email",
    "color",
    "group",
    "standardName",
    "importance",
    "status",
    "priority",
    "type",
    "kind",
    "token",
    "host",
    "baseUrl",
    "content",
    "filename",
  ]);
  if (stringFields.has(field)) return "string";
  return "unknown";
}

/**
 * Generates src/types/<platform>.ts from api.yaml so adapter imports resolve.
 * Overwrites the generic template stubs when capabilities/<platform>.api.yaml exists.
 */
function genTypesFromApiYaml(info: ApiYamlInfo, className: string, platform: string): string {
  const lines: string[] = [
    `// Generated from capabilities/${platform}.api.yaml — extend as needed.`,
    `// Re-generate: npx nx g @mp/generators:platform-app --name=${platform} --yamlFile=capabilities/${platform}.yaml --force`,
    "",
    "// Raw API response shapes — NOT @mp/task-core types.",
    "",
  ];

  const emitted = new Set<string>();

  // Collect all response field specs so we can look up explicit `type`/`enumValues`.
  function getResponseFieldSpecs(
    entity: ApiYamlEntity,
  ): Record<string, { from?: string; type?: string; enumValues?: string[]; nullable?: boolean }> {
    return {
      ...(entity.list?.response?.fields ?? {}),
      ...(entity.getOne?.response?.fields ?? {}),
    } as Record<
      string,
      { from?: string; type?: string; enumValues?: string[]; nullable?: boolean }
    >;
  }

  /** Resolve the TypeScript type for a single field, preferring explicit yaml `type`/`enumValues`. */
  function resolveFieldType(
    def: { type?: string; enumValues?: string[]; nullable?: boolean } | undefined,
    fallbackFieldName: string,
  ): string {
    if (def?.type) return def.type;
    if (def?.enumValues && def.enumValues.length > 0) {
      return def.enumValues.map((v) => `"${v}"`).join(" | ");
    }
    return tsPropTypeForApiField(fallbackFieldName);
  }

  for (const [entityName, entity] of Object.entries(info.entities)) {
    if (!entity?.platformType || emitted.has(entity.platformType)) continue;
    emitted.add(entity.platformType);

    const fieldSpecs = getResponseFieldSpecs(entity);
    const fieldNames = collectApiFieldNames(entity);
    lines.push(`export interface ${entity.platformType} {`);
    for (const field of fieldNames) {
      if (field === "id") {
        lines.push(`  id: string;`);
      } else {
        // Find the spec for this source field (matched by the `from` value)
        const spec = Object.values(fieldSpecs).find(
          (s) => (s as { from?: string }).from?.split(".")[0] === field,
        ) as { type?: string; enumValues?: string[]; nullable?: boolean } | undefined;
        const tsType = resolveFieldType(spec, field);
        lines.push(`  ${field}?: ${tsType};`);
      }
    }
    lines.push("}");
    lines.push("");

    const singular = singularizeEntity(entityName);
    const listQueryParams = (entity.list?.queryParams ?? {}) as Record<string, unknown>;
    const entityIsPaginated = info.hasPagination && info.paginationSizeParam in listQueryParams;

    if (entityIsPaginated) {
      const pageType = `${className}${cap(entityName)}PageResponse`;
      if (!emitted.has(pageType)) {
        emitted.add(pageType);
        lines.push(`export interface ${pageType} {`);
        lines.push(`  ${singular}s: ${entity.platformType}[];`);
        lines.push(`  ${info.paginationCursorField}?: string;`);
        lines.push("}");
        lines.push("");
      }
    }

    if (entity.create?.requestBody) {
      const payloadType = `${className}Create${cap(singular)}Payload`;
      if (!emitted.has(payloadType)) {
        emitted.add(payloadType);
        lines.push(`export type ${payloadType} = {`);
        for (const [key, rawDef] of Object.entries(
          entity.create.requestBody as Record<
            string,
            { to?: string; type?: string; enumValues?: string[]; nullable?: boolean }
          >,
        )) {
          const safeKey = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
          // Use the canonical (request key) name for inference — it's more reliable than
          // the Wrike API target name (e.g. `dueDate` → string, not `dates.due` → object).
          const tsType = resolveFieldType(rawDef, key);
          const nullSuffix = rawDef?.nullable ? " | null" : "";
          lines.push(`  ${safeKey}?: ${tsType}${nullSuffix};`);
        }
        lines.push("};");
        lines.push("");
      }
    }

    if (entity.update?.requestBody) {
      const payloadType = `${className}Update${cap(singular)}Payload`;
      if (!emitted.has(payloadType)) {
        emitted.add(payloadType);
        lines.push(`export type ${payloadType} = {`);
        for (const [key, rawDef] of Object.entries(
          entity.update.requestBody as Record<
            string,
            { to?: string; type?: string; enumValues?: string[]; nullable?: boolean }
          >,
        )) {
          const safeKey = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
          const tsType = resolveFieldType(rawDef, key);
          const nullSuffix = rawDef?.nullable ? " | null" : "";
          lines.push(`  ${safeKey}?: ${tsType}${nullSuffix};`);
        }
        lines.push("};");
        lines.push("");
      }
    }
  }

  lines.push(
    "// eslint-disable-next-line @typescript-eslint/no-empty-object-type",
    `export type ${className}TaskFilters = Record<string, never>;`,
    "",
  );

  return lines.join("\n");
}

/** Template variables derived from api.yaml for ServiceAdapter and related scaffolds. */
function deriveApiYamlTemplateVars(
  info: ApiYamlInfo,
  className: string,
): Record<string, string | boolean> {
  const tasksEntity = info.entities.tasks;
  const taskSingular = tasksEntity ? singularizeEntity("tasks") : "task";
  const commentsEntity = info.entities.comments;
  const commentSingular = commentsEntity ? singularizeEntity("comments") : "comment";
  const commentCreatePath = commentsEntity?.create?.path ?? "";
  const commentCreateInBody =
    !!commentsEntity?.create?.requestBody &&
    !extractPathParams(commentCreatePath).includes("taskId");

  return {
    taskPageKey: `${taskSingular}s`,
    taskListMethod: "getTasks",
    taskByIdMethod: `get${cap(taskSingular)}ById`,
    paginationParam: info.paginationCursorField,
    commentCreateInBody,
    commentCreatePayloadType: `${className}Create${cap(commentSingular)}Payload`,
  };
}

// ── Capabilities provider (string-templated for update-mode regeneration) ────

function formatSetupScopeConstant(
  constantName: string,
  setup: NonNullable<CapabilityMatrix["setup"]>,
): string {
  const levels = setup.scopeLevels
    .map((level) => {
      const fields = [
        `id: "${level.id}"`,
        `label: "${level.label}"`,
        `listSource: "${level.listSource}" as const`,
      ];
      if (level.parentLevelId) fields.push(`parentLevelId: "${level.parentLevelId}"`);
      if (level.isTaskListScope) fields.push("isTaskListScope: true");
      return `    { ${fields.join(", ")} }`;
    })
    .join(",\n");

  return `export const ${constantName}_SETUP_SCOPE: PlatformSetupScopeConfig = {
  scopeLevels: [
${levels}
  ],
  taskListScopeLevelId: "${setup.taskListScopeLevelId}",
  externalResourceMappings: ${setup.externalResourceMappings ?? false},
};`;
}

function genCapabilitiesProvider(vars: {
  className: string;
  constantName: string;
  platform: string;
  platformDisplay: string;
  connectionTitle: string;
  connectionDescription: string;
  caps: CapabilityMatrix["capabilities"];
  setup?: CapabilityMatrix["setup"];
  providerFlags?: string[];
}): string {
  const { caps, setup, providerFlags: providerFlagsRaw } = vars;
  const providerFlags = providerFlagsRaw ?? [];
  const capsRecord = caps as Record<string, unknown>;
  const boolLines = providerFlags.map((f) => `  ${f}: ${capsRecord[f] ?? false},`).join("\n");
  const setupImport = setup
    ? `\nimport type { PlatformCapabilities, PlatformSetupScopeConfig } from "@mp/task-core";`
    : `\nimport type { PlatformCapabilities } from "@mp/task-core";`;
  const setupConstant = setup ? `\n\n${formatSetupScopeConstant(vars.constantName, setup)}\n` : "";
  const setupScopeLine = setup ? `\n  setupScope: ${vars.constantName}_SETUP_SCOPE,` : "";

  return `"use client";
${setupImport}
import { PlatformCapabilitiesProvider } from "@mp/task-core";
import type { ReactNode } from "react";
${setupConstant}
export const ${vars.constantName}_CAPABILITIES: PlatformCapabilities = {
  platformName: "${vars.platform}",
  platformDisplayName: "${vars.platformDisplay}",
  platformLogo: null,
  connectionTitle: "${vars.connectionTitle}",
  connectionDescription: "${vars.connectionDescription}",
${boolLines}
  richTextFormat: "${caps.richTextFormat ?? "plain"}",
  dueDateDisplay: "${caps.dueDateDisplay ?? "date"}",${setupScopeLine}
};

export function ${vars.className}PlatformCapabilitiesProvider({ children }: { children: ReactNode }) {
  return (
    <PlatformCapabilitiesProvider value={${vars.constantName}_CAPABILITIES}>
      {children}
    </PlatformCapabilitiesProvider>
  );
}
`;
}

/**
 * Legacy fallback: seed globals.css from Jira for apps that pre-date the globals.css__tmpl__
 * template. New apps get globals.css directly from the template via generateFiles().
 */
function seedAppGlobalsCssFromJira(tree: Tree, projectRoot: string): void {
  const jiraGlobals = path.join(tree.root, "apps/jira/src/app/globals.css");
  const destGlobals = `${projectRoot}/src/app/globals.css`;
  if (!fs.existsSync(jiraGlobals)) {
    console.warn(
      `[platform-app] Reference ${path.relative(tree.root, jiraGlobals)} not found; skipped writing ${destGlobals}.`,
    );
    return;
  }
  tree.write(destGlobals, fs.readFileSync(jiraGlobals, "utf-8"));
}

/**
 * Ensures root `eslint.config.mjs` lists this app for `import/resolver` + Next `rootDir`,
 * so `@/` path aliases resolve under ESLint (same as TypeScript).
 */
function ensureEslintConfigIncludesApp(tree: Tree, appFolderName: string): void {
  const eslintPath = "eslint.config.mjs";
  if (!tree.exists(eslintPath)) return;
  const raw = tree.read(eslintPath, "utf-8");
  if (!raw) return;
  let content = raw;

  const tsRef = `"apps/${appFolderName}/tsconfig.json"`;
  if (!content.includes(tsRef)) {
    // Find any existing app tsconfig entry as an insertion anchor.
    const existingEntryRe = /"apps\/[^"]+\/tsconfig\.json",/;
    if (existingEntryRe.test(content)) {
      content = content.replace(existingEntryRe, (m) => `${m}\n            ${tsRef},`);
    } else {
      console.warn(
        `[platform-app] eslint.config.mjs: no existing apps/*/tsconfig.json entry found; add ${tsRef} to import/resolver typescript.project manually.`,
      );
      return;
    }
  }

  const appRoot = `"apps/${appFolderName}"`;
  if (!content.includes(appRoot)) {
    content = content.replace(
      /(rootDir:\s*\[)([^\]]*)(\])/s,
      (_m, start: string, inner: string, end: string) => {
        if (inner.includes(appFolderName)) return `${start}${inner}${end}`;
        const trimmed = inner.replace(/\s+$/u, "").replace(/,\s*$/u, "");
        return `${start}${trimmed}, ${appRoot}${end}`;
      },
    );
  }

  if (content !== raw) {
    tree.write(eslintPath, content);
    console.log(
      `[platform-app] Updated ${eslintPath} for app "${appFolderName}" (ESLint import resolver + Next rootDir).`,
    );
  }
}

// ── Main generator ────────────────────────────────────────────────────────────

function isNxCliDryRun(): boolean {
  return (
    process.argv.includes("--dryRun") ||
    process.argv.includes("--dry-run") ||
    process.argv.some((arg) => /^(?:--dryRun|--dry-run)=/u.test(arg))
  );
}

function isNxCliE2e(): boolean {
  return process.argv.includes("--e2e") || process.argv.some((arg) => /^--e2e=/u.test(arg));
}

export default async function generator(tree: Tree, options: PlatformAppGeneratorSchema) {
  const {
    name,
    yamlFile,
    dryRun: dryRunOption = false,
    update = false,
    e2e: e2eOption = false,
    force = false,
    initialCommit = true,
  } = options;
  /** Nx `nx g ... --dryRun` does not always set `options.dryRun` on the schema; detect the CLI flag too. */
  const dryRun = Boolean(dryRunOption) || isNxCliDryRun();
  const e2eOnly = Boolean(e2eOption) || isNxCliE2e();
  const projectNames = names(name);
  const projectRoot = `apps/${projectNames.fileName}`;

  // ── Step 1: Resolve + validate YAML ────────────────────────────────────────
  const yamlPath = path.join(tree.root, yamlFile);
  if (!fs.existsSync(yamlPath)) {
    throw new Error(`Capability YAML not found: ${yamlPath}`);
  }

  const matrix = loadAndResolveMatrix(yamlPath, tree.root);
  const caps = matrix.capabilities;
  const platform = matrix.platform;
  const auth = matrix.auth;
  const e2eEnabled = matrix.e2e?.enabled === true;
  const e2eConcreteImpl = matrix.e2e?.concreteImpl === true;
  const e2eProjectName = `${projectNames.fileName}-e2e`;
  const e2eProjectRoot = `apps/${e2eProjectName}`;

  // ── Step 2: Detect existing app ────────────────────────────────────────────
  const appExists = tree.exists(projectRoot);

  if (e2eOnly && update) {
    throw new Error(
      "Cannot use --e2e with --update.\n\n" +
        "  --e2e     Scaffold apps/<name>-e2e and wire nx run <name>:e2e (no capabilities provider or route stubs).\n" +
        "  --update  Sync the main app from YAML (capabilities provider + route stubs).\n",
    );
  }

  if (e2eOnly) {
    if (!e2eEnabled) {
      throw new Error(
        `--e2e requires e2e.enabled: true in ${yamlFile}.\n` +
          "Add:\n\n  e2e:\n    enabled: true\n",
      );
    }
    if (!appExists) {
      throw new Error(
        `--e2e requires an existing app at ${projectRoot}. Scaffold the app first, then run with --e2e.`,
      );
    }

    const normalizeE2eStr = (s: string) => s.replace(/\s+/g, " ").trim();

    scaffoldE2eProject(tree, {
      e2eProjectRoot,
      e2eProjectName,
      appName: projectNames.fileName,
      suiteClassName: `${projectNames.className}TaskSuite`,
      platformDisplay: platform.displayName,
      connectionTitle: normalizeE2eStr(
        platform.connectionTitle ?? `Connect to ${platform.displayName}`,
      ),
      hasOAuth: !!(auth && auth.type !== "api-key"),
      platform: platform.name,
      caps,
      setup: matrix.setup,
      concreteImpl: e2eConcreteImpl,
      offsetFromRoot: offsetFromRoot(e2eProjectRoot),
      force,
      dryRun,
    });

    if (dryRun) {
      await printDiff(tree, [e2eProjectRoot]);
      return;
    }

    await formatFiles(tree);
    console.log(`[e2e] Scaffolded ${e2eProjectRoot}. Run: nx run ${projectNames.fileName}:e2e`);
    return;
  }

  if (appExists && !update && !force && !dryRun) {
    throw new Error(
      `App "${projectRoot}" already exists.\n\n` +
        `  --update  Add new route stubs + regenerate capabilities provider, preserve everything else.\n` +
        `  --e2e     Scaffold apps/<name>-e2e and wire nx run <name>:e2e (requires e2e.enabled: true in YAML).\n` +
        `  --force   Overwrite all scaffold files (⚠ destructive for manual edits).\n` +
        `  --dry-run Preview what would change without writing.\n`,
    );
  }

  // ── Step 3: Generate static scaffold files ──────────────────────────────────
  const normalizeStr = (s: string) => s.replace(/\s+/g, " ").trim();

  const apiYamlPath = path.join(tree.root, `capabilities/${projectNames.fileName}.api.yaml`);
  const apiYamlExists = fs.existsSync(apiYamlPath);
  // Parse api.yaml when present — used to generate a real adapter and to pass
  // hasEnrichmentTransforms to the service adapter template.
  const apiYamlInfo = apiYamlExists ? parseApiYamlInfo(apiYamlPath) : null;

  const templateVars = {
    name: projectNames.fileName,
    className: projectNames.className,
    constantName: projectNames.constantName,
    platform: platform.name,
    platformConstant: platform.name.toUpperCase().replace(/-/g, "_"),
    platformDisplay: platform.displayName,
    connectionTitle: normalizeStr(platform.connectionTitle ?? `Connect to ${platform.displayName}`),
    connectionDescription: normalizeStr(
      platform.connectionDescription ??
        `Link your ${platform.displayName} account to manage tasks.`,
    ),
    ...caps,
    // Derived: true for any OAuth flow (oauth2-refresh, oauth2-static, oauth1).
    // Templates use this to conditionally render auth-failure providers and popup handlers.
    hasOAuth: !!(auth && auth.type !== "api-key"),
    // True when capabilities/<name>.api.yaml exists — enables generated normalizer imports.
    hasApiYaml: apiYamlExists,
    // True when api.yaml has fields with non-standard transforms (ID resolution required).
    // Service adapter template uses this to scaffold enrichment helpers.
    hasEnrichmentTransforms: apiYamlInfo?.hasEnrichmentTransforms ?? false,
    hasRequiresResolution: apiYamlInfo?.hasRequiresResolution ?? false,
    ...(apiYamlInfo ? deriveApiYamlTemplateVars(apiYamlInfo, projectNames.className) : {}),
    // Setup scope variables — used by SettingsPanel template and route stubs.
    externalResourceMappings: matrix.setup?.externalResourceMappings ?? false,
    // Human-readable label for the task-list scope (e.g. "folder" → "folder selection").
    // Used in SettingsPanel description text.
    scopeLabel:
      matrix.setup?.scopeLevels.map((l) => l.label.toLowerCase()).join(" and ") + " selection" ||
      "project selection",
    // Whether the platform uses dynamic data-centre hosts in the OAuth token response.
    hasDynamicHost: auth?.oauth2?.hasDynamicHost ?? false,
    offsetFromRoot: offsetFromRoot(projectRoot),
    tmpl: "",
  };

  const capabilitiesProviderPath = `${projectRoot}/src/providers/${projectNames.className}PlatformCapabilitiesProvider.tsx`;

  if (!appExists || force) {
    // First run or forced overwrite: generate everything from templates.
    // globals.css is produced by the globals.css__tmpl__ template (Tailwind v4 config).
    generateFiles(tree, path.join(__dirname, "files"), projectRoot, templateVars);

    const capabilityFlags = loadCapabilityFlags(tree.root);
    tree.write(
      capabilitiesProviderPath,
      genCapabilitiesProvider({
        className: projectNames.className,
        constantName: projectNames.constantName,
        platform: platform.name,
        platformDisplay: platform.displayName,
        connectionTitle: templateVars.connectionTitle,
        connectionDescription: templateVars.connectionDescription,
        caps,
        setup: matrix.setup,
        providerFlags: capabilityFlags.providerFlags,
      }),
    );

    // Remove the OAuth auth-failure provider for platforms that don't use OAuth.
    if (!auth || auth.type === "api-key") {
      const authFailurePath = `${projectRoot}/src/providers/auth-providers/${projectNames.className}AuthFailureProvider.tsx`;
      if (tree.exists(authFailurePath)) tree.delete(authFailurePath);
      const sessionHelperSpec = `${projectRoot}/src/test/__tests__/helpers/get${projectNames.className}UserIdFromSession.spec.ts`;
      if (tree.exists(sessionHelperSpec)) tree.delete(sessionHelperSpec);
    }

    // Refresh route + its unit test only apply to oauth2-refresh platforms.
    if (auth?.type !== "oauth2-refresh") {
      const refreshSpec = `${projectRoot}/src/test/__tests__/${projectNames.fileName}/auth-${projectNames.fileName}-refresh.spec.ts`;
      if (tree.exists(refreshSpec)) tree.delete(refreshSpec);
    }

    // Remove the settings panel for platforms that don't have a setup wizard.
    if (!caps.hasSetupWizard) {
      const settingsPanelPath = `${projectRoot}/src/components/connections/${projectNames.className}SettingsPanel.tsx`;
      if (tree.exists(settingsPanelPath)) tree.delete(settingsPanelPath);
    }

    // When api.yaml exists, overwrite the generic template-generated adapter and
    // HttpAdapter with versions that use real endpoint paths, correct API base path,
    // and response envelope unwrapping derived from the YAML.
    // This replaces the "/api/v1" placeholder and generic "/projects" stubs.
    if (apiYamlInfo) {
      const adapterPath = `${projectRoot}/src/platforms/${projectNames.fileName}/${projectNames.className}Adapter.ts`;
      const httpAdapterPath = `${projectRoot}/src/platforms/${projectNames.fileName}/${projectNames.className}HttpAdapter.ts`;
      tree.write(
        adapterPath,
        genAdapterFromApiYaml(
          apiYamlInfo,
          projectNames.className,
          projectNames.constantName,
          projectNames.fileName,
        ),
      );
      tree.write(
        httpAdapterPath,
        genHttpAdapterFromApiYaml(apiYamlInfo, projectNames.className, projectNames.fileName),
      );
      const typesPath = `${projectRoot}/src/types/${projectNames.fileName}.ts`;
      tree.write(
        typesPath,
        genTypesFromApiYaml(apiYamlInfo, projectNames.className, projectNames.fileName),
      );
      console.log(
        `[platform-app] Generated ${adapterPath} from capabilities/${projectNames.fileName}.api.yaml`,
      );
      console.log(
        `[platform-app] Generated ${httpAdapterPath} from capabilities/${projectNames.fileName}.api.yaml`,
      );
      console.log(
        `[platform-app] Generated ${typesPath} from capabilities/${projectNames.fileName}.api.yaml`,
      );
    }
  } else {
    // Update mode: always regenerate the capabilities provider from YAML.
    // All other template files are preserved (developer may have edited them).
    // Seed globals.css from Jira only if this is an old app that pre-dates the template.
    const destGlobals = `${projectRoot}/src/app/globals.css`;
    if (!tree.exists(destGlobals)) {
      seedAppGlobalsCssFromJira(tree, projectRoot);
    }
    const capabilityFlags = loadCapabilityFlags(tree.root);
    const nextCapabilities = genCapabilitiesProvider({
      className: projectNames.className,
      constantName: projectNames.constantName,
      platform: platform.name,
      platformDisplay: platform.displayName,
      connectionTitle: templateVars.connectionTitle,
      connectionDescription: templateVars.connectionDescription,
      caps,
      setup: matrix.setup,
      providerFlags: capabilityFlags.providerFlags,
    });
    const absCapabilities = path.join(tree.root, capabilitiesProviderPath);
    const existingOnDisk = fs.existsSync(absCapabilities)
      ? fs.readFileSync(absCapabilities, "utf-8")
      : null;
    const [formattedExisting, formattedNext] = await Promise.all([
      existingOnDisk
        ? prettier.format(existingOnDisk, { filepath: absCapabilities, parser: "typescript" })
        : Promise.resolve(""),
      prettier.format(nextCapabilities, { filepath: absCapabilities, parser: "typescript" }),
    ]);
    if (normalizeEol(formattedExisting) !== normalizeEol(formattedNext)) {
      tree.write(capabilitiesProviderPath, nextCapabilities);
      if (dryRun) {
        console.log(
          `[update] Capabilities provider differs from ${path.basename(yamlFile)} — see dry-run diff below (disk unchanged).`,
        );
      } else {
        console.log(
          `[update] Regenerated ${capabilitiesProviderPath} from ${path.basename(yamlFile)}.`,
        );
      }
    } else {
      console.log(`[update] Capabilities provider already matches ${path.basename(yamlFile)}.`);
    }
  }

  // ── Step 4: Write conditional API route stubs ───────────────────────────────
  // writeRouteStub skips existing files, and rewrites any that still import the
  // removed supabaseClient module so --update does not leave broken imports.
  const apiBase = `${projectRoot}/src/app/api`;
  const platformSlug = platform.name;
  const hasExternalResourceMappings =
    caps.hasSetupWizard === true && (matrix.setup?.externalResourceMappings ?? false);

  const leftoverSupabaseClient = `${projectRoot}/src/lib/supabaseClient.ts`;
  if (tree.exists(leftoverSupabaseClient)) {
    tree.delete(leftoverSupabaseClient);
  }

  // generateFiles does not run on --update, so these template-owned files are
  // refreshed here only when they still import the deleted supabase client.
  rewriteTemplateIfSupabaseImport(
    tree,
    `${projectRoot}/src/helpers/${projectNames.fileName}UserId.ts`,
    "src/helpers/__name__UserId.ts__tmpl__",
    templateVars,
  );
  rewriteTemplateIfSupabaseImport(
    tree,
    `${projectRoot}/src/services/${projectNames.fileName}Service.ts`,
    "src/services/__name__Service.ts__tmpl__",
    templateVars,
  );

  writeRouteStub(
    tree,
    `${projectRoot}/src/lib/config.ts`,
    genEnvConfigFile(platform.name, auth, caps),
  );

  writeRouteStub(tree, `${projectRoot}/.env.example`, genEnvExampleFile(platform.name, auth, caps));

  // Generate authStrategy.ts — the single instantiation point for the auth strategy.
  if (auth) {
    writeRouteStub(
      tree,
      `${projectRoot}/src/lib/authStrategy.ts`,
      genAuthStrategyFile(platformSlug, auth),
    );
  }

  // storeConfig.ts is generated here. tokenStore.ts has a single definition:
  // files/src/lib/tokenStore.ts__tmpl__ (written by generateFiles on first scaffold).
  writeRouteStub(tree, `${projectRoot}/src/lib/storeConfig.ts`, genStoreConfig(platformSlug));
  const tokenStorePath = `${projectRoot}/src/lib/tokenStore.ts`;
  if (!tree.exists(tokenStorePath)) {
    tree.write(
      tokenStorePath,
      renderPlatformTemplate("src/lib/tokenStore.ts__tmpl__", templateVars),
    );
  }

  // Generate host validator + repair utility for platforms with dynamic data-centre hosts.
  if (auth?.oauth2?.hasDynamicHost) {
    writeRouteStub(
      tree,
      `${projectRoot}/src/lib/${platformSlug}Host.ts`,
      genHostValidator(platformSlug),
    );
    writeRouteStub(
      tree,
      `${projectRoot}/src/lib/repair${projectNames.className}PlatformSite.ts`,
      genRepairPlatformSite(platformSlug, auth),
    );
  }

  writeRouteStub(
    tree,
    `${apiBase}/auth/${platformSlug}/status/route.ts`,
    genAuthStatusRoute(platformSlug),
  );
  writeRouteStub(
    tree,
    `${apiBase}/auth/${platformSlug}/disconnect/route.ts`,
    genDisconnectRoute(platformSlug, caps.hasSetupWizard === true),
  );
  writeRouteStub(
    tree,
    `${apiBase}/auth/${platformSlug}/connect/route.ts`,
    genConnectRoute(platformSlug, auth),
  );

  // Callback route: all OAuth flows (not api-key).
  if (auth && auth.type !== "api-key") {
    writeRouteStub(
      tree,
      `${apiBase}/auth/${platformSlug}/callback/route.ts`,
      genOAuthCallbackRoute(platformSlug, auth),
    );
  }

  // Refresh route: only oauth2-refresh (token expires and needs renewal).
  if (auth?.type === "oauth2-refresh") {
    writeRouteStub(
      tree,
      `${apiBase}/auth/${platformSlug}/refresh/route.ts`,
      genRefreshRoute(platformSlug),
    );
  }
  if (caps.hasSites) {
    writeRouteStub(tree, `${apiBase}/${platformSlug}/sites/route.ts`, genSitesRoute(platformSlug));
    writeRouteStub(
      tree,
      `${apiBase}/${platformSlug}/select-site/route.ts`,
      genSelectSiteRoute(platformSlug),
    );
  }

  // Shared Zod schemas used by issues POST (and other validated bodies).
  writeRouteStub(
    tree,
    `${projectRoot}/src/lib/schemas/route-schemas.ts`,
    fs.readFileSync(
      path.join(__dirname, "files/src/lib/schemas/route-schemas.ts__tmpl__"),
      "utf-8",
    ),
  );

  writeRouteStub(
    tree,
    `${apiBase}/${platformSlug}/projects/route.ts`,
    genProjectsRoute(platformSlug),
  );
  writeRouteStub(
    tree,
    `${apiBase}/${platformSlug}/select-project/route.ts`,
    genSelectProjectRoute(platformSlug),
  );
  if (caps.hasSetupWizard) {
    writeRouteStub(
      tree,
      `${apiBase}/setup/route.ts`,
      genSetupRoute(platformSlug, hasExternalResourceMappings),
    );
    if (hasExternalResourceMappings) {
      writeRouteStub(
        tree,
        `${apiBase}/setup/mappings/route.ts`,
        genSetupMappingsRoute(platformSlug),
      );
    }
    writeRouteStub(tree, `${apiBase}/setup/complete/route.ts`, genSetupCompleteRoute(platformSlug));

    // Generate the complete setup service (DB layer) from the setup YAML block.
    if (matrix.setup) {
      writeRouteStub(
        tree,
        `${projectRoot}/src/services/${platformSlug}SetupService.ts`,
        genSetupService(platformSlug, matrix.setup, hasExternalResourceMappings),
      );
    }

    // Platform-local hook re-exports — thin wrappers so imports stay consistent inside the app.
    const hooksBase = `${projectRoot}/src/hooks`;
    writeRouteStub(
      tree,
      `${hooksBase}/useSetup.ts`,
      `export { PLATFORM_SETUP_QUERY_KEY as SETUP_QUERY_KEY, usePlatformSetup as useSetup } from "@mp/ui";\n`,
    );
    writeRouteStub(
      tree,
      `${hooksBase}/useUpsertSetup.ts`,
      `export { useUpsertPlatformSetup as useUpsertSetup } from "@mp/ui";\n`,
    );
    if (hasExternalResourceMappings) {
      writeRouteStub(
        tree,
        `${hooksBase}/useSetupMappings.ts`,
        `export {\n  PLATFORM_SETUP_MAPPINGS_QUERY_KEY as SETUP_MAPPINGS_QUERY_KEY,\n  usePlatformSetupMappings as useSetupMappings,\n} from "@mp/ui";\n`,
      );
      writeRouteStub(
        tree,
        `${hooksBase}/useUpsertSetupMappings.ts`,
        `export { useUpsertPlatformSetupMappings as useUpsertSetupMappings } from "@mp/ui";\n`,
      );
    }
    writeRouteStub(
      tree,
      `${hooksBase}/useCompleteSetup.ts`,
      `export { useCompletePlatformSetup as useCompleteSetup } from "@mp/ui";\n`,
    );
  }
  writeRouteStub(tree, `${apiBase}/${platformSlug}/issues/route.ts`, genIssuesRoute(platformSlug));
  writeRouteStub(
    tree,
    `${apiBase}/${platformSlug}/issues/[issueIdOrKey]/route.ts`,
    genIssueRoute(platformSlug),
  );

  if (caps.hasStatusTransitions) {
    writeRouteStub(
      tree,
      `${apiBase}/${platformSlug}/issues/[issueIdOrKey]/transitions/route.ts`,
      genTransitionsRoute(platformSlug),
    );
  }
  if (caps.hasIssueTypes) {
    writeRouteStub(
      tree,
      `${apiBase}/${platformSlug}/issue-types/route.ts`,
      genIssueTypesRoute(platformSlug),
    );
  }
  if (caps.hasPriorities) {
    writeRouteStub(
      tree,
      `${apiBase}/${platformSlug}/project-priorities/route.ts`,
      genPrioritiesRoute(platformSlug),
    );
  }
  if (caps.hasAssignees) {
    writeRouteStub(
      tree,
      `${apiBase}/${platformSlug}/assignees/route.ts`,
      genAssigneesRoute(platformSlug),
    );
    writeRouteStub(
      tree,
      `${apiBase}/${platformSlug}/current-user/route.ts`,
      genCurrentUserRoute(platformSlug),
    );
  }

  writeRouteStub(
    tree,
    `${apiBase}/${platformSlug}/statuses/[projectKey]/route.ts`,
    genStatusesRoute(platformSlug),
  );

  if (caps.hasComments) {
    writeRouteStub(
      tree,
      `${apiBase}/${platformSlug}/comments/route.ts`,
      genCommentsRoute(platformSlug),
    );
  }

  writeRouteStub(
    tree,
    `${apiBase}/${platformSlug}/permissions/route.ts`,
    genPermissionsRoute(platformSlug),
  );

  if (caps.hasAttachments) {
    writeRouteStub(
      tree,
      `${apiBase}/${platformSlug}/attachment/[attachmentId]/route.ts`,
      genAttachmentRoute(platformSlug),
    );
    writeRouteStub(
      tree,
      `${apiBase}/${platformSlug}/issues/[issueIdOrKey]/attachments/route.ts`,
      genUploadAttachmentsRoute(platformSlug),
    );
  }
  if (caps.hasAiWorkBreakdown) {
    writeRouteStub(
      tree,
      `${apiBase}/ai/parse-requirements/route.ts`,
      genParseRequirementsRoute(platformSlug),
    );
    writeRouteStub(tree, `${apiBase}/workbreakdown/route.ts`, genWorkbreakdownRoute(platformSlug));
    writeRouteStub(
      tree,
      `${apiBase}/workbreakdown/[draftId]/route.ts`,
      genWorkbreakdownDraftRoute(platformSlug),
    );
    writeRouteStub(
      tree,
      `${apiBase}/workbreakdown/[draftId]/publish/route.ts`,
      genWorkbreakdownPublishRoute(platformSlug),
    );
  }

  // Route/auth unit tests — idempotent (skips existing files). Lands on first
  // scaffold via generateFiles and on --update for apps that predate these stubs.
  writePlatformRouteTestStubs(tree, projectRoot, templateVars, auth);

  // ── Step 5: Register NX project ────────────────────────────────────────────
  if (!appExists || force) {
    const projectConfig = {
      root: projectRoot,
      projectType: "application" as const,
      sourceRoot: `${projectRoot}/src`,
      targets: {
        build: {
          executor: "@nx/next:build",
          outputs: ["{options.outputPath}"],
          options: { outputPath: `dist/apps/${projectNames.fileName}` },
        },
        serve: {
          executor: "nx:run-commands",
          defaultConfiguration: "development",
          options: {
            command: "next dev --webpack",
            cwd: `{workspaceRoot}/apps/${projectNames.fileName}`,
          },
          configurations: {
            development: { command: "next dev --webpack" },
            production: { command: "next start" },
          },
        },
        lint: { executor: "@nx/eslint:lint" },
        test: { executor: "@nx/vite:test" },
        typecheck: {
          executor: "nx:run-commands",
          inputs: ["default", "{workspaceRoot}/tsconfig.base.json"],
          cache: true,
          options: {
            command: "tsc --noEmit --project tsconfig.json",
            cwd: "{projectRoot}",
          },
        },
        "audit-capabilities": {
          executor: "nx:run-commands",
          options: {
            command: `node tools/audit-capabilities.js ${projectNames.fileName}`,
            cwd: "{workspaceRoot}",
          },
        },
        "audit-shadows": {
          executor: "nx:run-commands",
          options: {
            command: `node tools/audit-shadows.js ${projectNames.fileName}`,
            cwd: "{workspaceRoot}",
          },
        },
        "check-sync": {
          executor: "nx:run-commands",
          options: {
            command: `node tools/check-capabilities-sync.js ${projectNames.fileName}`,
            cwd: "{workspaceRoot}",
          },
        },
        "sync-capabilities": {
          executor: "nx:run-commands",
          options: {
            command: `nx g @mp/generators:platform-app ${projectNames.fileName} --yamlFile capabilities/${projectNames.fileName}.yaml --update`,
            cwd: "{workspaceRoot}",
          },
        },
        "check-template-drift": {
          executor: "nx:run-commands",
          options: {
            command: `nx g @mp/generators:platform-app ${projectNames.fileName} --yamlFile capabilities/${projectNames.fileName}.yaml --force --dryRun`,
            cwd: "{workspaceRoot}",
          },
        },
        "generate-mappings": {
          executor: "nx:run-commands",
          options: {
            command: `node tools/generators/generate-mappings/generateMappings.js --platform ${projectNames.fileName}`,
            cwd: "{workspaceRoot}",
          },
        },
        "validate-mappings": {
          executor: "nx:run-commands",
          options: {
            command: `node tools/generators/generate-mappings/generateMappings.js --platform ${projectNames.fileName} --validate`,
            cwd: "{workspaceRoot}",
          },
        },
        "validate-http-adapter": {
          executor: "nx:run-commands",
          options: {
            command: `node tools/validate-http-adapter.js --platform ${projectNames.fileName}`,
            cwd: "{workspaceRoot}",
          },
        },
        ...(e2eEnabled
          ? { e2e: buildMainAppE2eTarget(projectNames.fileName, e2eProjectRoot) }
          : {}),
      },
      ...(e2eEnabled ? { implicitDependencies: [e2eProjectName] } : {}),
      tags: [`scope:${projectNames.fileName}`, "type:app"],
    };

    if (appExists) {
      // force mode on an existing app: update the registered project config rather
      // than trying to add it again (addProjectConfiguration throws if already present).
      updateProjectConfiguration(tree, projectNames.fileName, projectConfig);
    } else {
      addProjectConfiguration(tree, projectNames.fileName, projectConfig);
      ensureEslintConfigIncludesApp(tree, projectNames.fileName);
    }
  }

  // ── Step 5b: Register platform in libs/task-core SYSTEMS constant ──────────
  const systemsPath = "libs/task-core/src/constants/systems.ts";
  if (tree.exists(systemsPath)) {
    const content = tree.read(systemsPath, "utf-8") ?? "";
    const newKey = projectNames.constantName;
    const newValue = projectNames.className;
    if (!content.includes(`${newKey}:`)) {
      const insertPoint = content.lastIndexOf("} as const;");
      if (insertPoint !== -1) {
        const updated =
          content.slice(0, insertPoint) +
          `  ${newKey}: "${newValue}",\n` +
          content.slice(insertPoint);
        tree.write(systemsPath, updated);
      }
    }
  }

  // ── Step 5c: Register platform scope config in platformSetupScopes.ts ───────
  if (matrix.setup) {
    const scopesPath = "libs/task-core/src/constants/platformSetupScopes.ts";
    if (tree.exists(scopesPath)) {
      const scopesContent = tree.read(scopesPath, "utf-8") ?? "";
      const constName = `${projectNames.constantName}_SETUP_SCOPE`;
      if (!scopesContent.includes(constName)) {
        const scopeLevelsCode = matrix.setup.scopeLevels
          .map((l) => {
            const parts = [
              `id: "${l.id}"`,
              `label: "${l.label}"`,
              `listSource: "${l.listSource}"`,
              ...(l.parentLevelId ? [`parentLevelId: "${l.parentLevelId}"`] : []),
              ...(l.isTaskListScope ? [`isTaskListScope: true`] : []),
            ];
            return `    { ${parts.join(", ")} }`;
          })
          .join(",\n");
        const newConst = `\n/** Mirrors \`capabilities/${platformSlug}.yaml\` → setup block. */\nexport const ${constName}: PlatformSetupScopeConfig = {\n  scopeLevels: [\n${scopeLevelsCode},\n  ],\n  taskListScopeLevelId: "${matrix.setup.taskListScopeLevelId}",\n  externalResourceMappings: ${matrix.setup.externalResourceMappings ?? false},\n};\n`;

        // Insert the new constant before the PLATFORM_SETUP_SCOPES lookup object.
        const lookupInsertPoint = scopesContent.indexOf("export const PLATFORM_SETUP_SCOPES:");
        const withNewConst =
          lookupInsertPoint !== -1
            ? scopesContent.slice(0, lookupInsertPoint) +
              newConst +
              "\n" +
              scopesContent.slice(lookupInsertPoint)
            : scopesContent + newConst;

        // Add the new entry into the PLATFORM_SETUP_SCOPES record.
        const lookupEntry = `  ${platformSlug}: ${constName},\n`;
        const lookupEnd = withNewConst.lastIndexOf("};");
        const withEntry =
          lookupEnd !== -1
            ? withNewConst.slice(0, lookupEnd) + lookupEntry + withNewConst.slice(lookupEnd)
            : withNewConst;

        tree.write(scopesPath, withEntry);
      }
    }
  }

  // ── Step 5d: Append Azure PostgreSQL tables to db/schema.sql ───────────────
  // Only on first scaffold (not --update or --force re-runs that merely regenerate
  // the capabilities provider). Skips if this platform's tables are already present.
  if (!update) {
    genDatabaseSchema(tree, platformSlug, caps, matrix.setup, auth);
  }

  // ── Step 6: Dry-run diff output ─────────────────────────────────────────────
  const dryRunRoots = [projectRoot, ...(e2eEnabled ? [e2eProjectRoot] : [])];
  if (dryRun) {
    await printDiff(tree, dryRunRoots);
    // Return without calling formatFiles — NX discards the virtual tree on dry-run.
    return;
  }

  await formatFiles(tree);

  // ── Step 7: Auto-run mapping generator if api.yaml exists ──────────────────
  if (fs.existsSync(apiYamlPath)) {
    const mappingGenPath = path.join(
      tree.root,
      "tools/generators/generate-mappings/generateMappings.js",
    );
    if (fs.existsSync(mappingGenPath)) {
      const result = spawnSync("node", [mappingGenPath, "--platform", projectNames.fileName], {
        cwd: tree.root,
        encoding: "utf-8",
        stdio: "inherit",
      });
      if (result.status !== 0) {
        console.warn(
          `[platform-app] generate-mappings exited with code ${result.status ?? "unknown"}. Run manually: npx nx run ${projectNames.fileName}:generate-mappings`,
        );
      }
    }
  }

  // ── Step 8: E2E project (when capabilities YAML has e2e.enabled: true) ─────
  if (e2eEnabled) {
    scaffoldE2eProject(tree, {
      e2eProjectRoot,
      e2eProjectName,
      appName: projectNames.fileName,
      suiteClassName: `${projectNames.className}TaskSuite`,
      platformDisplay: platform.displayName,
      connectionTitle: templateVars.connectionTitle,
      hasOAuth: templateVars.hasOAuth,
      platform: platform.name,
      caps,
      setup: matrix.setup,
      concreteImpl: e2eConcreteImpl,
      offsetFromRoot: offsetFromRoot(e2eProjectRoot),
      force,
      dryRun,
    });
  }

  if (!appExists && initialCommit) {
    const commitPaths = [
      projectRoot,
      ...(e2eEnabled && tree.exists(e2eProjectRoot) ? [e2eProjectRoot] : []),
    ];
    return () => createInitialAppCommit(tree.root, commitPaths, projectNames.fileName);
  }
}

interface ScaffoldE2eOptions {
  e2eProjectRoot: string;
  e2eProjectName: string;
  appName: string;
  suiteClassName: string;
  platformDisplay: string;
  connectionTitle: string;
  hasOAuth: boolean;
  platform: string;
  caps: CapabilityMatrix["capabilities"];
  setup?: CapabilityMatrix["setup"];
  concreteImpl: boolean;
  offsetFromRoot: string;
  force: boolean;
  dryRun: boolean;
}

function buildE2eTemplateVars(params: {
  e2eProjectName: string;
  appName: string;
  suiteClassName: string;
  platformDisplay: string;
  connectionTitle: string;
  hasOAuth: boolean;
  offsetFromRoot: string;
  platform: string;
  caps: CapabilityMatrix["capabilities"];
  setup?: CapabilityMatrix["setup"];
  concreteImpl: boolean;
}): Record<string, string | boolean> {
  const setupScopeLevelIds = params.setup?.scopeLevels?.map((level) => level.id) ?? [];
  const taskListScopeLevelId = params.setup?.taskListScopeLevelId ?? "project";
  const taskListScopeLevelLabel =
    params.setup?.scopeLevels?.find((level) => level.id === taskListScopeLevelId)?.label ??
    "Project";

  return {
    tmpl: "",
    e2eProjectName: params.e2eProjectName,
    appName: params.appName,
    suiteClassName: params.suiteClassName,
    platformDisplay: params.platformDisplay,
    connectionTitle: params.connectionTitle,
    hasOAuth: params.hasOAuth,
    offsetFromRoot: params.offsetFromRoot,
    platform: params.platform,
    hasSites: params.caps.hasSites ?? false,
    hasPlatformLogo: true,
    hasSetupWizard: params.caps.hasSetupWizard ?? false,
    hasIssueTypes: params.caps.hasIssueTypes ?? false,
    hasPriorities: params.caps.hasPriorities ?? false,
    hasAssignees: params.caps.hasAssignees ?? false,
    hasDueDate: params.caps.hasDueDate ?? false,
    hasParentIssue: params.caps.hasParentIssue ?? false,
    hasComments: params.caps.hasComments ?? false,
    hasCommentReplies: params.caps.hasCommentReplies ?? false,
    hasSubtasks: params.caps.hasSubtasks ?? false,
    hasStatusTransitions: params.caps.hasStatusTransitions ?? false,
    hasAttachments: params.caps.hasAttachments ?? false,
    workflowScopedStatusSelection: params.caps.workflowScopedStatusSelection ?? false,
    hasExternalResourceMappings: params.setup?.externalResourceMappings ?? false,
    setupScopeLevelIdsJson: JSON.stringify(setupScopeLevelIds),
    taskListScopeLevelId,
    taskListScopeLevelLabel,
    richTextFormat: params.caps.richTextFormat ?? "plain",
    dueDateDisplay: params.caps.dueDateDisplay ?? "date",
    concreteImpl: params.concreteImpl,
  };
}

function buildMainAppE2eTarget(appName: string, e2eProjectRoot: string) {
  return {
    executor: "@nx/playwright:playwright",
    outputs: [`{workspaceRoot}/dist/.playwright/apps/${appName}`],
    options: {
      config: `${e2eProjectRoot}/playwright.config.ts`,
    },
  };
}

interface MainAppProjectJson {
  implicitDependencies?: string[];
  targets?: Record<string, unknown>;
  [key: string]: unknown;
}

function patchMainAppProjectJsonForE2e(
  tree: Tree,
  opts: { appName: string; e2eProjectName: string; e2eProjectRoot: string },
): boolean {
  const projectJsonPath = `apps/${opts.appName}/project.json`;
  if (!tree.exists(projectJsonPath)) {
    return false;
  }

  const config = JSON.parse(tree.read(projectJsonPath, "utf-8") ?? "{}") as MainAppProjectJson;
  const implicitDependencies = new Set(config.implicitDependencies ?? []);
  implicitDependencies.add(opts.e2eProjectName);

  const updated: MainAppProjectJson = {
    ...config,
    implicitDependencies: [...implicitDependencies],
    targets: {
      ...(config.targets ?? {}),
      e2e: buildMainAppE2eTarget(opts.appName, opts.e2eProjectRoot),
    },
  };

  tree.write(projectJsonPath, `${JSON.stringify(updated, null, 2)}\n`);
  return true;
}

function scaffoldE2eProject(tree: Tree, opts: ScaffoldE2eOptions): void {
  const {
    e2eProjectRoot,
    e2eProjectName,
    appName,
    suiteClassName,
    platformDisplay,
    connectionTitle,
    hasOAuth,
    platform,
    caps,
    setup,
    concreteImpl,
    offsetFromRoot: e2eOffsetFromRoot,
    force,
    dryRun,
  } = opts;

  const e2eScaffolded = tree.exists(`${e2eProjectRoot}/playwright.config.ts`);
  if (e2eScaffolded && !force) {
    if (!dryRun) {
      console.log(
        `[platform-app] E2E project "${e2eProjectRoot}" already scaffolded — skipped (use --force to overwrite).`,
      );
    }
  } else {
    const e2eTemplateVars = buildE2eTemplateVars({
      e2eProjectName,
      appName,
      suiteClassName,
      platformDisplay,
      connectionTitle,
      hasOAuth,
      offsetFromRoot: e2eOffsetFromRoot,
      platform,
      caps,
      setup,
      concreteImpl,
    });

    generateFiles(tree, path.join(__dirname, "files-e2e"), e2eProjectRoot, e2eTemplateVars);
  }

  registerE2eLintProject(tree, { e2eProjectRoot, e2eProjectName, appName });
  wireMainAppE2eTarget(tree, { appName, e2eProjectName, e2eProjectRoot });
}

function registerE2eLintProject(
  tree: Tree,
  opts: { e2eProjectRoot: string; e2eProjectName: string; appName: string },
): void {
  const { e2eProjectRoot, e2eProjectName, appName } = opts;

  const e2eProjectConfig = {
    root: e2eProjectRoot,
    projectType: "application" as const,
    sourceRoot: `${e2eProjectRoot}/src`,
    implicitDependencies: [appName],
    targets: {
      lint: {
        executor: "@nx/eslint:lint",
        options: {
          lintFilePatterns: [`${e2eProjectRoot}/**/*.ts`],
        },
      },
    },
    tags: [`scope:${appName}`, "type:e2e"],
  };

  let e2eProjectRegistered = false;
  try {
    readProjectConfiguration(tree, e2eProjectName);
    e2eProjectRegistered = true;
  } catch {
    e2eProjectRegistered = false;
  }

  if (e2eProjectRegistered) {
    updateProjectConfiguration(tree, e2eProjectName, e2eProjectConfig);
  } else {
    addProjectConfiguration(tree, e2eProjectName, e2eProjectConfig);
    ensureEslintConfigIncludesApp(tree, e2eProjectName);
  }
}

/** E2E tests live under apps/<app>-e2e; the runnable Nx target stays on the main app. */
function wireMainAppE2eTarget(
  tree: Tree,
  opts: { appName: string; e2eProjectName: string; e2eProjectRoot: string },
): void {
  const { appName, e2eProjectName, e2eProjectRoot } = opts;
  const legacyPlaywrightConfig = `apps/${appName}/playwright.config.ts`;

  if (tree.exists(legacyPlaywrightConfig)) {
    tree.delete(legacyPlaywrightConfig);
  }

  let wiredViaNx = false;
  try {
    const projectConfig = readProjectConfiguration(tree, appName);
    const implicitDependencies = new Set(projectConfig.implicitDependencies ?? []);
    implicitDependencies.add(e2eProjectName);

    updateProjectConfiguration(tree, appName, {
      ...projectConfig,
      implicitDependencies: [...implicitDependencies],
      targets: {
        ...projectConfig.targets,
        e2e: buildMainAppE2eTarget(appName, e2eProjectRoot),
      },
    });
    wiredViaNx = true;
  } catch {
    // Fall back to patching apps/<app>/project.json directly (e.g. --e2e on existing apps).
  }

  const wiredViaProjectJson = patchMainAppProjectJsonForE2e(tree, opts);

  if (!wiredViaNx && !wiredViaProjectJson) {
    console.warn(
      `[platform-app] Skipped wiring e2e target on "${appName}" — no Nx project config or apps/${appName}/project.json found.`,
    );
  }
}

// ── database schema generator ─────────────────────────────────────────────────

/**
 * Appends the platform's core tables to db/schema.sql (the cumulative Azure
 * PostgreSQL reference). Does not write per-platform migration files.
 *
 * Tables generated:
 *   <platform>_connections  — always
 *   <platform>_sessions     — always
 *   <platform>_user_setup   — when hasSetupWizard: true
 *   <platform>_site_project_mappings — when setup.externalResourceMappings: true
 */
function genDatabaseSchema(
  tree: Tree,
  platform: string,
  caps: CapabilityMatrix["capabilities"],
  setup: CapabilityMatrix["setup"] | undefined,
  auth: AuthBlock | undefined,
): void {
  const p = platform; // short alias
  const hasDynHost = auth?.oauth2?.hasDynamicHost ?? false;
  const hasSetup = caps.hasSetupWizard === true && !!setup;
  const hasMappings = hasSetup && (setup?.externalResourceMappings ?? false);
  const taskListLevel = setup?.taskListScopeLevelId ?? "project";
  const connRef = `public.${p}_connections`;

  // Derive the site column note — dynamic-host platforms start with an empty default.
  const siteColComment = hasDynHost
    ? `\n  -- Data-centre host from OAuth token response (e.g. https://app-us2.example.com).\n  -- Empty string for legacy connections; repaired on next token refresh.`
    : "";
  const siteColDefault = hasDynHost ? " default ''" : "";
  const hasRefreshToken = auth?.type === "oauth2-refresh";

  const coreSQL = `-- ${toPascal(p)} core connection + session tables.

create table if not exists public.${p}_connections (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,${siteColComment}
  ${p}_site text not null${siteColDefault},
  ${p}_project text not null default '',
  ${p}_account_id text,
  access_token_encrypted text not null,
  refresh_token_encrypted text${hasRefreshToken ? "" : " default null"},
  expiry timestamptz${hasRefreshToken ? " not null" : ""},
  status text not null default 'active'
    check (status in ('active', 'inactive')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id)
);

create index if not exists idx_${p}_connections_user_id
  on public.${p}_connections (user_id, status);

comment on table public.${p}_connections is
  'One row per user representing their ${toPascal(p)} OAuth connection. Tokens are AES-256-GCM encrypted in the app before write.';

create table if not exists public.${p}_sessions (
  id uuid primary key default gen_random_uuid(),
  session_token text unique not null,
  ${p}_account_id text not null,
  created_at timestamp default now(),
  expires_at timestamp not null
);

create index if not exists idx_${p}_sessions_token
  on public.${p}_sessions (session_token);

comment on table public.${p}_sessions is
  'Maps opaque browser session tokens to ${toPascal(p)} account identifiers.';
`;

  const setupSQL = !hasSetup
    ? ""
    : `
-- ${toPascal(p)} setup wizard state (${taskListLevel} selection + completion gate).
create table if not exists public.${p}_user_setup (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  ${p}_connection_id uuid not null references ${connRef} (id) on delete cascade,
  ${p}_site_id text not null,
  ${p}_site_url text not null,
  ${p}_site_name text,
  scope_selections jsonb not null,
  task_list_scope_level_id text default '${taskListLevel}',
  -- NULL = wizard in progress; non-NULL = completed and Task View is accessible.
  setup_completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id)
);

create index if not exists idx_${p}_user_setup_user_id
  on public.${p}_user_setup (user_id);

create index if not exists idx_${p}_user_setup_connection_id
  on public.${p}_user_setup (${p}_connection_id);

comment on column public.${p}_user_setup.scope_selections is
  'JSON map of scope level id → { id, key, name } selection.';

comment on column public.${p}_user_setup.task_list_scope_level_id is
  'Leaf scope level whose selection gates the task list (${p}: ${taskListLevel}).';
`;

  const mappingsSQL = !hasMappings
    ? ""
    : `
-- Per-Sitecore-site ${toPascal(p)} scope overrides (context-aware task list).
create table if not exists public.${p}_site_project_mappings (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  ${p}_connection_id uuid not null references ${connRef} (id) on delete cascade,
  sai_site_id text not null,
  sai_site_name text,
  ${p}_site_id text,
  ${p}_site_url text,
  ${p}_site_name text,
  ${p}_project_id text not null,
  ${p}_project_key text not null,
  ${p}_project_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_${p}_site_project_mappings_user_id
  on public.${p}_site_project_mappings (user_id);

create index if not exists idx_${p}_site_project_mappings_connection_id
  on public.${p}_site_project_mappings (${p}_connection_id);

create unique index if not exists uq_${p}_site_project_mappings_user_sai_site
  on public.${p}_site_project_mappings (user_id, sai_site_id);

comment on table public.${p}_site_project_mappings is
  'Maps Sitecore websites to ${toPascal(p)} ${taskListLevel}s for context-aware task management.';
`;

  // ── Append to db/schema.sql (cumulative Azure PostgreSQL reference) ────────
  const schemaPath = "db/schema.sql";
  if (!tree.exists(schemaPath)) {
    console.warn(
      `[platform-app] ${schemaPath} not found — skipped appending ${toPascal(p)} tables.`,
    );
    return;
  }

  const schemaContent = tree.read(schemaPath, "utf-8") ?? "";
  // Only add if this platform's connection table is not already present.
  if (!schemaContent.includes(`public.${p}_connections`)) {
    const schemaSectionHeader = `\n-- ── ${toPascal(p)} ${"─".repeat(Math.max(1, 75 - toPascal(p).length))}\n-- Scaffolded by the ${toPascal(p)} app generator.\n\n`;
    const insertMarker = "-- ── <next platform>";
    const insertPoint = schemaContent.indexOf(insertMarker);
    const platformBlock = schemaSectionHeader + coreSQL + setupSQL + mappingsSQL;
    const updated =
      insertPoint !== -1
        ? schemaContent.slice(0, insertPoint) +
          platformBlock +
          "\n" +
          schemaContent.slice(insertPoint)
        : schemaContent + platformBlock;
    tree.write(schemaPath, updated);
  }
}

// ── helpers ───────────────────────────────────────────────────────────────────

const toPascal = (s: string) => names(s).className;

function runGit(workspaceRoot: string, args: string[]) {
  return spawnSync("git", args, {
    cwd: workspaceRoot,
    encoding: "utf-8",
  });
}

function createInitialAppCommit(
  workspaceRoot: string,
  projectRoots: string[],
  projectName: string,
) {
  const candidatePaths = [
    ...projectRoots,
    "eslint.config.mjs",
    "tsconfig.base.json",
    "libs/task-core/src/constants/systems.ts",
    "libs/task-core/src/constants/platformSetupScopes.ts",
    "db/schema.sql",
  ];
  const trackedPaths = candidatePaths.filter((p) => fs.existsSync(path.join(workspaceRoot, p)));
  const add = runGit(workspaceRoot, ["add", "--", ...trackedPaths]);
  if (add.status !== 0) {
    console.warn(
      `[platform-app] Failed to stage generated files for initial commit:\n${add.stderr}`,
    );
    return;
  }

  const diff = runGit(workspaceRoot, ["diff", "--cached", "--quiet", "--", ...trackedPaths]);
  if (diff.status === 0) {
    console.warn(
      `[platform-app] Skipped initial commit for ${projectName}: no generated changes were staged.`,
    );
    return;
  }

  const commit = runGit(workspaceRoot, [
    "commit",
    "-m",
    `chore: scaffold ${projectName} app`,
    "--",
    ...trackedPaths,
  ]);

  if (commit.status !== 0) {
    throw new Error(`[platform-app] Initial commit failed:\n${commit.stderr || commit.stdout}`);
  }

  // lint-staged restores the working tree to the pre-format state after committing.
  // Sync working tree back to HEAD so no spurious "modified" files remain.
  runGit(workspaceRoot, ["checkout", "HEAD", "--", ...trackedPaths]);

  console.log(`[platform-app] Created initial commit for ${projectName}.`);
}

function referencesSupabaseClient(content: string): boolean {
  return content.includes("supabaseClient");
}

/** Renders a platform-app file template. Single source for files that also ship as __tmpl__. */
function renderPlatformTemplate(
  templateRelativePath: string,
  vars: Record<string, unknown>,
): string {
  const templatePath = path.join(__dirname, "files", templateRelativePath);
  return ejs.render(fs.readFileSync(templatePath, "utf-8"), vars);
}

/**
 * On --update, generateFiles does not refresh template-owned files. Rewrite one
 * when it still imports the deleted supabase client.
 */
function rewriteTemplateIfSupabaseImport(
  tree: Tree,
  dest: string,
  templateRelativePath: string,
  vars: Record<string, unknown>,
): void {
  if (!tree.exists(dest)) return;
  const existing = tree.read(dest, "utf-8") ?? "";
  if (!referencesSupabaseClient(existing)) return;
  tree.write(dest, renderPlatformTemplate(templateRelativePath, vars));
  console.log(`[update] Rewrote ${dest} — it still imported supabaseClient.`);
}

/**
 * Writes `content` to `filePath` when the file is missing.
 * Rewrites an existing file that still imports supabaseClient so --update can
 * delete that module without leaving broken imports.
 */
function writeRouteStub(tree: Tree, filePath: string, content: string) {
  if (!tree.exists(filePath)) {
    tree.write(filePath, content);
    return;
  }
  const existing = tree.read(filePath, "utf-8") ?? "";
  if (referencesSupabaseClient(existing)) {
    tree.write(filePath, content);
    console.log(`[update] Rewrote ${filePath} — it still imported supabaseClient.`);
  }
}

/**
 * Renders route/auth unit-test templates into `src/test/__tests__/` when missing.
 * Mirrors Jira's layout: `src/test/__tests__/<platform>/` + helpers.
 */
function writePlatformRouteTestStubs(
  tree: Tree,
  projectRoot: string,
  templateVars: Record<string, unknown>,
  auth: AuthBlock | undefined,
): void {
  const name = String(templateVars["name"]);
  const className = String(templateVars["className"]);
  const templatesDir = path.join(__dirname, "files/src/test/__tests__");

  const specs: { template: string; dest: string; include?: boolean }[] = [
    {
      template: path.join(templatesDir, "__name__", "__name__-issues-get.spec.ts__tmpl__"),
      dest: `${projectRoot}/src/test/__tests__/${name}/${name}-issues-get.spec.ts`,
    },
    {
      template: path.join(templatesDir, "__name__", "__name__-issues-post.spec.ts__tmpl__"),
      dest: `${projectRoot}/src/test/__tests__/${name}/${name}-issues-post.spec.ts`,
    },
    {
      template: path.join(templatesDir, "__name__", "__name__-projects.spec.ts__tmpl__"),
      dest: `${projectRoot}/src/test/__tests__/${name}/${name}-projects.spec.ts`,
    },
    {
      template: path.join(templatesDir, "__name__", "auth-__name__-status.spec.ts__tmpl__"),
      dest: `${projectRoot}/src/test/__tests__/${name}/auth-${name}-status.spec.ts`,
    },
    {
      template: path.join(templatesDir, "__name__", "auth-__name__-refresh.spec.ts__tmpl__"),
      dest: `${projectRoot}/src/test/__tests__/${name}/auth-${name}-refresh.spec.ts`,
      include: auth?.type === "oauth2-refresh",
    },
    {
      template: path.join(templatesDir, "__name__", "auth-negative.spec.ts__tmpl__"),
      dest: `${projectRoot}/src/test/__tests__/${name}/auth-negative.spec.ts`,
    },
    {
      template: path.join(
        templatesDir,
        "helpers",
        "get__className__UserIdFromSession.spec.ts__tmpl__",
      ),
      dest: `${projectRoot}/src/test/__tests__/helpers/get${className}UserIdFromSession.spec.ts`,
      include: !!(auth && auth.type !== "api-key"),
    },
  ];

  for (const { template, dest, include } of specs) {
    if (include === false) continue;
    if (!fs.existsSync(template)) {
      console.warn(`[platform-app] Missing route-test template: ${template}`);
      continue;
    }
    const rendered = ejs.render(fs.readFileSync(template, "utf-8"), templateVars);
    writeRouteStub(tree, dest, rendered);
  }
}

// ── new platform-specific file generators ─────────────────────────────────────

/** Generates src/lib/storeConfig.ts — PostgresTokenStore table/column names. */
function genStoreConfig(platform: string): string {
  const UPPER = platform.toUpperCase().replace(/-/g, "_");
  return `import type { TokenStoreConfig } from "@mp/token-storage";

/**
 * Shared PostgresTokenStore table/column configuration for the ${toPascal(platform)} app.
 * Consumed by all auth routes and the repair utility so table names stay in one place.
 */
export const ${UPPER}_STORE_CONFIG: TokenStoreConfig = {
  connectionsTable: "${platform}_connections",
  sessionsTable: "${platform}_sessions",
  siteColumn: "${platform}_site",
  projectColumn: "${platform}_project",
  accountIdColumn: "${platform}_account_id",
};
`;
}

/**
 * Generates src/lib/<platform>Host.ts — SSRF-safe host validator for platforms
 * where the OAuth token response includes a dynamic `host` field.
 * Only emitted when auth.oauth2.hasDynamicHost is true.
 */
function genHostValidator(platform: string): string {
  const C = toPascal(platform);
  // Derive the root domain (e.g. "wrike.com") from the platform name as a default.
  // Developers should review this and adjust the allowlist if needed.
  const rootDomain = `${platform}.com`;
  return `/**
 * Validates and normalises the ${C} data-centre host from the OAuth token response.
 * Prevents SSRF by restricting to *.${rootDomain} origins.
 * Review and update the allowlist below if your platform uses other domains.
 */
export function normalize${C}Host(host: string): string {
  const trimmed = host.trim();
  if (!trimmed) {
    throw new Error("${C} token response is missing the host field.");
  }

  let url: URL;
  try {
    url = new URL(trimmed.startsWith("http") ? trimmed : \`https://\${trimmed}\`);
  } catch {
    throw new Error("Invalid ${C} host in token response.");
  }

  const hostname = url.hostname.toLowerCase();
  if (hostname !== "${rootDomain}" && !hostname.endsWith(".${rootDomain}")) {
    throw new Error("${C} host is not on the allowlist.");
  }

  return url.origin;
}

export function isPlaceholder${C}Site(site: string | null | undefined): boolean {
  if (!site) return true;
  const normalized = site.trim().toLowerCase();
  return (
    normalized.includes("todo_replace") ||
    normalized === "" ||
    normalized === "https://todo_replace_with_platform_site"
  );
}

export function isPlaceholder${C}UserId(userId: string | null | undefined): boolean {
  if (!userId) return true;
  return userId.trim().toLowerCase().includes("todo_replace");
}

export const ${platform.toUpperCase().replace(/-/g, "_")}_MISSING_HOST_MESSAGE =
  "${C} connection is missing a data-centre host. Disconnect and reconnect to ${C}.";
`;
}

/**
 * Generates src/lib/repair<Platform>PlatformSite.ts — backfills the stored host for
 * connections created before the OAuth callback persisted the data-centre host.
 * Only emitted when auth.oauth2.hasDynamicHost is true.
 */
function genRepairPlatformSite(platform: string, auth: AuthBlock): string {
  const C = toPascal(platform);
  const UPPER = platform.toUpperCase().replace(/-/g, "_");
  const tokenUrl =
    auth.type === "oauth2-refresh" || auth.type === "oauth2-static"
      ? (auth.oauth2?.tokenUrl ?? `https://TODO_${UPPER}_TOKEN_URL`)
      : `https://TODO_${UPPER}_TOKEN_URL`;
  return `import type { ConnectionRecord } from "@mp/token-storage";

import { env } from "@/lib/config";
import { create${C}TokenStore } from "@/lib/tokenStore";
import { normalize${C}Host, ${UPPER}_MISSING_HOST_MESSAGE } from "@/lib/${platform}Host";

const ${UPPER}_TOKEN_URL = "${tokenUrl}";

type ${C}RefreshResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  host?: string;
};

/**
 * Backfills the \`${platform}_site\` column for connections created before the OAuth
 * callback stored the data-centre host. ${C} includes \`host\` on token refresh responses.
 */
export async function repair${C}PlatformSite(
  userId: string,
  connection: ConnectionRecord,
): Promise<string> {
  if (!connection.token.refreshToken) {
    throw new Error(${UPPER}_MISSING_HOST_MESSAGE);
  }

  const tokenRes = await fetch(${UPPER}_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: env.${UPPER}_CLIENT_ID,
      client_secret: env.${UPPER}_CLIENT_SECRET,
      refresh_token: connection.token.refreshToken,
    }).toString(),
  });

  if (!tokenRes.ok) {
    throw new Error(${UPPER}_MISSING_HOST_MESSAGE);
  }

  const tokenData = (await tokenRes.json()) as ${C}RefreshResponse;
  if (!tokenData.access_token || !tokenData.host) {
    throw new Error(${UPPER}_MISSING_HOST_MESSAGE);
  }

  const platformSite = normalize${C}Host(tokenData.host);
  const expiry = tokenData.expires_in
    ? new Date(Date.now() + tokenData.expires_in * 1000).toISOString()
    : connection.token.expiry;

  const store = create${C}TokenStore();
  await store.saveConnection({
    userId,
    platformSite,
    platformProject: connection.platformProject,
    token: {
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token ?? connection.token.refreshToken,
      expiry,
      tokenType: "bearer",
    },
  });

  return platformSite;
}
`;
}

/**
 * Generates src/services/<platform>SetupService.ts — Azure PostgreSQL setup CRUD
 * via query() from @mp/db. Only emitted when capabilities.hasSetupWizard is true.
 * Mapping helpers are emitted only when setup.externalResourceMappings is true.
 * Developers complete the TODO for connection-specific validation (e.g. SSRF host check).
 */
function genSetupService(
  platform: string,
  setup: NonNullable<CapabilityMatrix["setup"]>,
  hasMappings: boolean,
): string {
  const C = toPascal(platform);
  const UPPER = platform.toUpperCase().replace(/-/g, "_");
  const taskListLevel = setup.taskListScopeLevelId;
  const mappingTypeImports = hasMappings
    ? `  PlatformSetupMapping,
  UpsertPlatformSetupMappingItem,
`
    : "";
  const wipeMappings = hasMappings
    ? `  try {
    await query(\`delete from ${platform}_site_project_mappings where user_id = $1\`, [userId]);
  } catch (err) {
    throw new Error(\`Failed to delete ${C} setup mappings: \${dbErrorMessage(err)}\`);
  }
`
    : "";
  const mappingsSection = hasMappings
    ? `
const mapMappingRow = (row: Record<string, unknown>): PlatformSetupMapping => ({
  id: String(row["id"]),
  userId: String(row["user_id"]),
  connectionId: String(row["${platform}_connection_id"]),
  externalResourceId: String(row["sai_site_id"]),
  externalResourceName: (row["sai_site_name"] as string | null) ?? null,
  siteId: (row["${platform}_site_id"] as string | null) ?? null,
  siteUrl: (row["${platform}_site_url"] as string | null) ?? null,
  siteName: (row["${platform}_site_name"] as string | null) ?? null,
  projectId: String(row["${platform}_project_id"]),
  projectKey: String(row["${platform}_project_key"]),
  projectName: (row["${platform}_project_name"] as string | null) ?? null,
  createdAt: toIsoString(row["created_at"]),
  updatedAt: toIsoString(row["updated_at"]),
});

export const getUserSetupMappings = async (userId: UserId): Promise<PlatformSetupMapping[]> => {
  try {
    const { rows } = await query<Record<string, unknown>>(
      \`select * from ${platform}_site_project_mappings where user_id = $1 order by created_at asc\`,
      [userId],
    );
    return rows.map((row) => mapMappingRow(row));
  } catch (err) {
    throw new Error(\`Failed to fetch setup mappings: \${dbErrorMessage(err)}\`);
  }
};

export const upsertUserSetupMappings = async (
  userId: UserId,
  connectionId: string,
  mappings: UpsertPlatformSetupMappingItem[],
): Promise<PlatformSetupMapping[]> => {
  const connection = await getUserConnection(userId);

  try {
    await query(\`delete from ${platform}_site_project_mappings where user_id = $1\`, [userId]);
  } catch (err) {
    throw new Error(\`Failed to clear existing mappings: \${dbErrorMessage(err)}\`);
  }

  if (mappings.length === 0) return [];

  // SQL text is constant. Mapping fields are bound parameters, never interpolated.
  try {
    const { rows } = await query<Record<string, unknown>>(
      \`insert into ${platform}_site_project_mappings (
         user_id, ${platform}_connection_id, sai_site_id, sai_site_name,
         ${platform}_site_id, ${platform}_site_url, ${platform}_site_name,
         ${platform}_project_id, ${platform}_project_key, ${platform}_project_name
       )
       select $1, $2, t.sai_site_id, t.sai_site_name,
              t.site_id, t.site_url, t.site_name,
              t.project_id, t.project_key, t.project_name
       from unnest(
         $3::text[], $4::text[], $5::text[], $6::text[], $7::text[],
         $8::text[], $9::text[], $10::text[]
       ) as t(
         sai_site_id, sai_site_name, site_id, site_url, site_name,
         project_id, project_key, project_name
       )
       returning *\`,
      [
        userId,
        connectionId,
        mappings.map((m) => m.externalResourceId),
        mappings.map((m) => m.externalResourceName ?? null),
        mappings.map((m) => m.siteId || connection.platformSite),
        mappings.map((m) => m.siteUrl || connection.platformSite),
        mappings.map((m) => m.siteName ?? null),
        mappings.map((m) => m.projectId),
        mappings.map((m) => m.projectKey),
        mappings.map((m) => m.projectName ?? null),
      ],
    );
    return rows.map((row) => mapMappingRow(row));
  } catch (err) {
    throw new Error(\`Failed to insert mappings: \${dbErrorMessage(err)}\`);
  }
};
`
    : "";

  return `import { query } from "@mp/db";
import type {
  PlatformScopeSelection,
${mappingTypeImports}  PlatformSetupRecord,
  UpsertPlatformSetupPayload,
} from "@mp/task-core";

import { create${C}TokenStore } from "@/lib/tokenStore";

export type UserId = string;

const ${UPPER}_TASK_LIST_LEVEL = "${taskListLevel}";

function dbErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "Unknown error";
}

function toIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function toIsoStringOrNull(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  return String(value);
}

const mapSetupRow = (row: Record<string, unknown>): PlatformSetupRecord => {
  const raw = row["scope_selections"];
  const scopeSelections: Record<string, PlatformScopeSelection> =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, PlatformScopeSelection>)
      : {};

  const leaf = scopeSelections[${UPPER}_TASK_LIST_LEVEL];

  return {
    id: String(row["id"]),
    userId: String(row["user_id"]),
    connectionId: String(row["${platform}_connection_id"]),
    scopeSelections,
    taskListScopeLevelId:
      (row["task_list_scope_level_id"] as string | null) ?? ${UPPER}_TASK_LIST_LEVEL,
    siteId: String(row["${platform}_site_id"] ?? ""),
    siteUrl: String(row["${platform}_site_url"] ?? ""),
    siteName: (row["${platform}_site_name"] as string | null) ?? null,
    defaultProjectId: leaf?.id ?? "",
    defaultProjectKey: leaf?.key ?? "",
    defaultProjectName: leaf?.name ?? null,
    setupCompletedAt: toIsoStringOrNull(row["setup_completed_at"]),
    createdAt: toIsoString(row["created_at"]),
    updatedAt: toIsoString(row["updated_at"]),
  };
};

export const hasUserConnection = async (userId: UserId): Promise<boolean> => {
  const connection = await create${C}TokenStore().getConnection(userId);
  return connection !== null;
};

export const getUserConnection = async (userId: UserId) => {
  const connection = await create${C}TokenStore().getConnection(userId);
  if (!connection) {
    throw new Error("No active ${C} connection found for user.");
  }

  // TODO: If your platform uses dynamic hosts (hasDynamicHost: true),
  // validate the stored site here with isPlaceholder${C}Site() and throw if missing.

  return {
    connectionId: connection.connectionId,
    platformSite: connection.platformSite,
    platformProject: connection.platformProject,
  };
};

export const getUserSetup = async (userId: UserId): Promise<PlatformSetupRecord | null> => {
  try {
    const { rows } = await query<Record<string, unknown>>(
      \`select * from ${platform}_user_setup where user_id = $1 limit 1\`,
      [userId],
    );
    const data = rows[0] ?? null;
    return data ? mapSetupRow(data) : null;
  } catch (err) {
    throw new Error(\`Failed to fetch setup: \${dbErrorMessage(err)}\`);
  }
};

export const upsertUserSetup = async (
  userId: UserId,
  connectionId: string,
  params: UpsertPlatformSetupPayload,
): Promise<PlatformSetupRecord> => {
  const taskListScopeLevelId = params.taskListScopeLevelId ?? ${UPPER}_TASK_LIST_LEVEL;
  const scopeSelections = params.scopeSelections ?? {};

  const leaf = scopeSelections[taskListScopeLevelId];
  if (!leaf?.id || !leaf.key) {
    throw new Error(\`${C} setup requires a '${taskListLevel}' scope selection.\`);
  }

  const connection = await getUserConnection(userId);

  let data: Record<string, unknown> | undefined;
  try {
    const { rows } = await query<Record<string, unknown>>(
      \`insert into ${platform}_user_setup (
         user_id, ${platform}_connection_id, ${platform}_site_id, ${platform}_site_url, ${platform}_site_name,
         scope_selections, task_list_scope_level_id, updated_at
       )
       values ($1, $2, $3, $4, $5, $6::jsonb, $7, now())
       on conflict (user_id) do update set
         ${platform}_connection_id = excluded.${platform}_connection_id,
         ${platform}_site_id = excluded.${platform}_site_id,
         ${platform}_site_url = excluded.${platform}_site_url,
         ${platform}_site_name = excluded.${platform}_site_name,
         scope_selections = excluded.scope_selections,
         task_list_scope_level_id = excluded.task_list_scope_level_id,
         updated_at = now()
       returning *\`,
      [
        userId,
        connectionId,
        connection.platformSite,
        connection.platformSite,
        null,
        JSON.stringify(scopeSelections),
        taskListScopeLevelId,
      ],
    );
    data = rows[0];
  } catch (err) {
    throw new Error(\`Failed to upsert setup: \${dbErrorMessage(err)}\`);
  }
  if (!data) {
    throw new Error("Failed to upsert setup: Unknown error");
  }

  await create${C}TokenStore().updateProject(userId, leaf.key);

  return mapSetupRow(data);
};

export const completeUserSetup = async (userId: UserId): Promise<void> => {
  try {
    await query(
      \`update ${platform}_user_setup
       set setup_completed_at = now(), updated_at = now()
       where user_id = $1\`,
      [userId],
    );
  } catch (err) {
    throw new Error(\`Failed to complete setup: \${dbErrorMessage(err)}\`);
  }
};

/** Deletes the user's ${C} setup config${hasMappings ? " and website-to-scope mappings" : ""}. */
export const disconnectAndWipeUser${C} = async (userId: UserId): Promise<void> => {
${wipeMappings}  try {
    await query(\`delete from ${platform}_user_setup where user_id = $1\`, [userId]);
  } catch (err) {
    throw new Error(\`Failed to delete ${C} setup: \${dbErrorMessage(err)}\`);
  }
};
${mappingsSection}`;
}

// ── route stub generators ─────────────────────────────────────────────────────

function genEnvConfigFile(
  platform: string,
  auth: AuthBlock | undefined,
  caps: CapabilityMatrix["capabilities"],
): string {
  const UPPER = platform.toUpperCase().replace(/-/g, "_");
  const lines = [
    "  // ── Azure PostgreSQL ────────────────────────────────────────────────────",
    "  DATABASE_URL: z.string().min(1),",
    "",
  ];

  if (auth?.type === "oauth2-refresh" || auth?.type === "oauth2-static") {
    lines.push(
      `  // ${toPascal(platform)} OAuth`,
      `  ${UPPER}_CLIENT_ID: z.string().min(1),`,
      `  ${UPPER}_CLIENT_SECRET: z.string().min(1),`,
      `  ${UPPER}_REDIRECT_URI: z.string().url(),`,
      "",
    );
  } else if (auth?.type === "oauth1") {
    lines.push(
      `  // ${toPascal(platform)} OAuth`,
      `  ${UPPER}_CONSUMER_KEY: z.string().min(1),`,
      `  ${UPPER}_CONSUMER_SECRET: z.string().min(1),`,
      `  ${UPPER}_CALLBACK_URL: z.string().url(),`,
      "",
    );
  }

  lines.push(
    `  // ${toPascal(platform)} webhooks (optional)`,
    `  ${UPPER}_WEBHOOK_SECRET: z.string().min(16).optional(),`,
    "",
    "  // Azure Web PubSub (optional — real-time push; falls back to polling when absent)",
    "  AZURE_WEBPUBSUB_CONNECTION_STRING: z.string().min(1).optional(),",
    "",
  );

  if (caps.hasAiWorkBreakdown) {
    lines.push(
      "  // AI (optional; route can fall back to a stub when absent)",
      "  OPENAI_API_KEY: z.string().optional(),",
      "",
    );
  }

  lines.push("  // App", "  NEXT_PUBLIC_APP_URL: z.string().url().optional(),");

  return `import { validateEnv } from "@mp/shared";
import { z } from "zod";

const serverEnvSchema = z.object({
${lines.join("\n")}
});

export type ServerEnv = z.infer<typeof serverEnvSchema>;
export const env = validateEnv(serverEnvSchema);
`;
}

function genEnvExampleFile(
  platform: string,
  auth: AuthBlock | undefined,
  caps: CapabilityMatrix["capabilities"],
): string {
  const UPPER = platform.toUpperCase().replace(/-/g, "_");
  const pascal = toPascal(platform);
  const lines: string[] = [
    `# ── Azure PostgreSQL ${"─".repeat(75 - 20)}`,
    `# Server-only. Do not prefix with NEXT_PUBLIC_ — the browser must never see this.`,
    `DATABASE_URL=postgresql://app_user:<password>@<host>.postgres.database.azure.com:5432/<db>?sslmode=require`,
    ``,
  ];

  if (auth?.type === "oauth2-refresh" || auth?.type === "oauth2-static") {
    lines.push(
      `# ── ${pascal} OAuth ${"─".repeat(75 - pascal.length - 9)}`,
      `${UPPER}_CLIENT_ID=<client-id>`,
      `${UPPER}_CLIENT_SECRET=<client-secret>`,
      `# Must exactly match the callback URL registered in your ${pascal} app`,
      `${UPPER}_REDIRECT_URI=http://localhost:3000/api/auth/${platform}/callback`,
      ``,
      `# ── ${pascal} Webhooks (optional) ${"─".repeat(75 - pascal.length - 22)}`,
      `# Set a secret when registering webhooks with ${pascal}. If absent, signature`,
      `# verification is skipped (acceptable for local dev; required in production).`,
      `# Must be at least 16 characters.`,
      `# ${UPPER}_WEBHOOK_SECRET=<random-secret-min-16-chars>`,
      ``,
    );
  } else if (auth?.type === "oauth1") {
    lines.push(
      `# ── ${pascal} OAuth 1.0a ${"─".repeat(75 - pascal.length - 13)}`,
      `${UPPER}_CONSUMER_KEY=<consumer-key>`,
      `${UPPER}_CONSUMER_SECRET=<consumer-secret>`,
      `${UPPER}_CALLBACK_URL=http://localhost:3000/api/auth/${platform}/callback`,
      ``,
    );
  } else if (auth?.type === "api-key") {
    lines.push(
      `# ── ${pascal} API Key ${"─".repeat(75 - pascal.length - 11)}`,
      `${UPPER}_API_KEY=<api-key>`,
      ``,
    );
  }

  lines.push(
    `# ── Azure Web PubSub (optional) ${"─".repeat(75 - 33)}`,
    `# Enables real-time browser notification when ${pascal} webhook events arrive.`,
    `# Without this, UI refresh falls back to polling /api/${platform}/sync-signal.`,
    `# Find the connection string in the Azure portal under your Web PubSub resource → Keys.`,
    `# AZURE_WEBPUBSUB_CONNECTION_STRING=Endpoint=https://<name>.webpubsub.azure.com;AccessKey=<key>;Version=1.0;`,
    ``,
  );

  if (caps.hasAiWorkBreakdown) {
    lines.push(
      `# ── AI work breakdown (optional) ${"─".repeat(75 - 33)}`,
      `# Omit to use the built-in stub (no OpenAI call, deterministic output).`,
      `# OPENAI_API_KEY=sk-...`,
      ``,
    );
  }

  lines.push(`# ── App ${"─".repeat(75 - 7)}`, `NEXT_PUBLIC_APP_URL=http://localhost:3000`);

  return lines.join("\n") + "\n";
}

function genAuthStrategyFile(platform: string, auth: AuthBlock): string {
  const UPPER = platform.toUpperCase().replace(/-/g, "_");
  const C = toPascal(platform);
  const tokenStoreBlock = `create${C}TokenStore()`;

  if (auth.type === "oauth2-refresh" || auth.type === "oauth2-static") {
    const o2 = auth.oauth2!;
    const scopesLine = (o2.scopes ?? []).map((s) => `"${s}"`).join(", ");
    const extraParamsBlock = o2.extraParams
      ? `\n    extraParams: {\n${Object.entries(o2.extraParams)
          .map(([k, v]) => `      ${k}: "${v}"`)
          .join(",\n")},\n    },`
      : "";
    const rotatingLine =
      auth.type === "oauth2-refresh" && o2.rotatingRefreshToken
        ? "\n    rotatingRefreshToken: true,"
        : "";
    const authMethodLine = o2.tokenEndpointAuthMethod
      ? `\n    tokenEndpointAuthMethod: "${o2.tokenEndpointAuthMethod}",`
      : "";
    const scopeSeparatorLine = o2.scopeSeparator
      ? `\n    scopeSeparator: ${JSON.stringify(o2.scopeSeparator)},`
      : "";

    return `import { createAuthStrategy } from "@mp/auth";

import { env } from "./config";
import { create${C}TokenStore } from "./tokenStore";

export const authStrategy = createAuthStrategy({
  type: "${auth.type}",
  oauth2: {
    authorizeUrl: "${o2.authorizeUrl}",
    tokenUrl: "${o2.tokenUrl}",${scopeSeparatorLine}
    scopes: [${scopesLine}],${extraParamsBlock}${rotatingLine}${authMethodLine}
    clientId: env.${UPPER}_CLIENT_ID,
    clientSecret: env.${UPPER}_CLIENT_SECRET,
    redirectUri: env.${UPPER}_REDIRECT_URI,
  },
  tokenStore: ${tokenStoreBlock},
});
`;
  }

  if (auth.type === "oauth1") {
    const o1 = auth.oauth1!;
    return `import { createAuthStrategy } from "@mp/auth";

import { env } from "./config";
import { create${C}TokenStore } from "./tokenStore";

export const authStrategy = createAuthStrategy({
  type: "oauth1",
  oauth1: {
    requestTokenUrl: "${o1.requestTokenUrl}",
    authorizeUrl: "${o1.authorizeUrl}",
    accessTokenUrl: "${o1.accessTokenUrl}",
    signatureMethod: "${o1.signatureMethod}",
    consumerKey: env.${UPPER}_CONSUMER_KEY,
    consumerSecret: env.${UPPER}_CONSUMER_SECRET,
    callbackUrl: env.${UPPER}_CALLBACK_URL,
  },
  tokenStore: ${tokenStoreBlock},
});
`;
  }

  // api-key
  return `import { createAuthStrategy } from "@mp/auth";

import { env } from "./config";
import { create${C}TokenStore } from "./tokenStore";

export const authStrategy = createAuthStrategy({
  type: "api-key",
  tokenStore: ${tokenStoreBlock},
});
`;
}

function genAuthStatusRoute(platform: string) {
  return `import { type NextRequest, NextResponse } from "next/server";

import { get${toPascal(platform)}UserIdFromSession } from "@/helpers/${platform}UserId";
import { authStrategy } from "@/lib/authStrategy";

export async function GET(request: NextRequest) {
  const userId = await get${toPascal(platform)}UserIdFromSession(request);
  if (!userId) return NextResponse.json({ connected: false });
  const result = await authStrategy.status(userId);
  return NextResponse.json(result);
}
`;
}

function genDisconnectRoute(platform: string, hasSetupWizard = false) {
  const C = toPascal(platform);
  const wipeImport = hasSetupWizard
    ? `\nimport { disconnectAndWipeUser${C} } from "@/services/${platform}SetupService";`
    : "";
  const wipeBlock = hasSetupWizard
    ? `
  let wipe = false;
  try {
    const body = (await request.json()) as { wipe?: boolean };
    wipe = body?.wipe === true;
  } catch {
    // Body is optional.
  }

  if (userId) {
    await authStrategy.revoke(userId);
    const store = create${C}TokenStore();
    await store.deleteSessionsForUser(userId);
    if (wipe) {
      await disconnectAndWipeUser${C}(userId);
    }
  }`
    : `
  if (userId) {
    await authStrategy.revoke(userId);
    const store = create${C}TokenStore();
    await store.deleteSessionsForUser(userId);
  }`;

  return `import { type NextRequest, NextResponse } from "next/server";

import { clear${C}Cookie } from "@/helpers/cookies";
import { get${C}UserIdFromSession } from "@/helpers/${platform}UserId";
import { authStrategy } from "@/lib/authStrategy";
import { create${C}TokenStore } from "@/lib/tokenStore";${wipeImport}

export async function POST(request: NextRequest) {
  const userId = await get${C}UserIdFromSession(request);
${wipeBlock}
  await clear${C}Cookie();
  return NextResponse.json({ ok: true });
}
`;
}

function genConnectRoute(platform: string, auth: AuthBlock | undefined) {
  if (auth?.type === "api-key") {
    return `import { type NextRequest, NextResponse } from "next/server";

import { get${toPascal(platform)}UserIdFromSession } from "@/helpers/${platform}UserId";
import { authStrategy } from "@/lib/authStrategy";

export async function POST(request: NextRequest) {
  const userId = await get${toPascal(platform)}UserIdFromSession(request);
  if (!userId) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  const { apiKey } = (await request.json()) as { apiKey: string };
  await authStrategy.handleCallback({ apiKey }, userId);
  return NextResponse.json({ ok: true });
}
`;
  }

  return `import { getClientKey, rateLimit } from "@mp/shared";
import crypto from "crypto";
import { type NextRequest, NextResponse } from "next/server";

import { authStrategy } from "@/lib/authStrategy";

/**
 * Initiates the ${toPascal(platform)} OAuth flow.
 * Generates a CSRF state token, stores it in a short-lived cookie, and redirects
 * to the platform's authorization endpoint. The callback route verifies this state.
 */
export async function GET(request: NextRequest) {
  const { allowed, retryAfter } = rateLimit(getClientKey(request), 20, 60_000);
  if (!allowed) {
    return NextResponse.json(
      { error: "Too many requests. Please try again later." },
      { status: 429, headers: { "Retry-After": String(retryAfter) } },
    );
  }

  const state = crypto.randomBytes(32).toString("hex");
  const authorizeUrl = authStrategy.getConnectUrl(state);
  const response = NextResponse.redirect(authorizeUrl);
  response.cookies.set("oauth_state", state, {
    httpOnly: true,
    secure: true,
    sameSite: "none",
    path: "/",
    maxAge: 60 * 10, // 10 minutes — enough for the user to complete the OAuth flow
  });
  return response;
}
`;
}

/**
 * OAuth callback scaffold. The two TODOs (userId + platformSite) are intentionally
 * left for manual completion — they differ significantly per platform and require
 * careful reading of the platform's API docs. See the Wrike implementation at
 * apps/wrike/src/app/api/auth/wrike/callback/route.ts for a complete reference.
 *
 * Key platform patterns:
 *   userId    — always fetched from the platform's "me" endpoint after token exchange:
 *                 Jira:    GET https://api.atlassian.com/me              → accountId
 *                 Wrike:   GET {host}/api/v4/contacts?me=true            → data[0].id
 *                 Asana:   GET https://app.asana.com/api/1.0/users/me    → data.gid
 *                 Monday:  POST https://api.monday.com/v2 (GraphQL)      → me.id
 *                 Linear:  POST https://api.linear.app/graphql (GraphQL) → viewer.id
 *                 ClickUp: GET https://api.clickup.com/api/v2/user       → user.id
 *
 *   platformSite — static for most platforms; dynamic for a few:
 *                 Wrike:   token response includes \`host\` field (e.g. "app-eu.wrike.com")
 *                          → MUST validate against an allowlist before use (SSRF risk)
 *                 Jira:    call /oauth/token/accessible-resources to discover cloudId
 *                          → store cloudId; reconstruct URL as https://api.atlassian.com/ex/jira/{cloudId}
 *                 All others (Asana, Monday, Linear, ClickUp, Trello): use a fixed constant
 */
function genOAuthCallbackRoute(platform: string, auth: AuthBlock) {
  const UPPER = platform.toUpperCase().replace(/-/g, "_");
  const C = toPascal(platform);
  const tokenUrl =
    auth.type === "oauth2-refresh" || auth.type === "oauth2-static"
      ? (auth.oauth2?.tokenUrl ?? `https://TODO_${UPPER}_TOKEN_URL`)
      : `https://TODO_${UPPER}_TOKEN_URL`;
  const hasDynamicHost = auth.oauth2?.hasDynamicHost === true;
  const profileEndpoint = auth.oauth2?.postAuthProfileEndpoint ?? "";
  const idPath = auth.oauth2?.postAuthIdPath ?? "id";

  // Build the userId/platformSite resolution block based on capabilities.
  const resolutionBlock = hasDynamicHost
    ? `
  // Validate and normalise the data-centre host from the token response.
  // Skipping this check would allow SSRF — always validate dynamic hosts.
  let platformSite: string;
  try {
    platformSite = normalize${C}Host(tokenData.host ?? "");
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invalid host in token response.";
    console.error("[callback] Host validation failed:", msg, { host: tokenData.host });
    return NextResponse.json({ error: msg }, { status: 502 });
  }

  // Fetch the platform user profile to get a stable userId.
  const profileRes = await fetch(\`\${platformSite}${profileEndpoint}\`, {
    headers: { Authorization: \`Bearer \${access_token}\` },
  });
  if (!profileRes.ok) {
    return NextResponse.json({ error: "Could not fetch user profile" }, { status: 502 });
  }
  const profileData = (await profileRes.json()) as Record<string, unknown>;
  // Extract userId via path: ${idPath}
  const userId = String(${idPath.replace(/data\[0\]\./, "(profileData?.data as Record<string, unknown>[])?.[0]?.").replace(/^(\w+)$/, "profileData?.$1") ?? `profileData?.id`} ?? "");
  if (!userId) {
    return NextResponse.json({ error: "Could not resolve user id from profile" }, { status: 502 });
  }`
    : `
  // TODO: Fetch the platform user profile to get a stable userId.
  // See the JSDoc above this function for per-platform "me" endpoint references.
  // NEVER skip this step — storing tokens without a userId makes them unrecoverable.
  const userId = "TODO_REPLACE_WITH_REAL_USER_ID";

  // TODO: Determine platformSite (the base URL stored alongside the token).
  // For static platforms (Asana, Monday, Linear, ClickUp) use a hardcoded constant.
  const platformSite = "TODO_REPLACE_WITH_PLATFORM_SITE";`;

  const dynamicHostImport = hasDynamicHost
    ? `import { normalize${C}Host } from "@/lib/${platform}Host";\n`
    : "";

  const dynamicHostTokenField = hasDynamicHost
    ? `\n    host?: string; // data-centre host — MUST be validated before use`
    : "";

  return `import { getClientKey, rateLimit } from "@mp/shared";
import crypto from "crypto";
import { type NextRequest, NextResponse } from "next/server";

import { env } from "@/lib/config";
${dynamicHostImport}import { create${C}TokenStore } from "@/lib/tokenStore";

const ${UPPER}_TOKEN_URL = "${tokenUrl}";

function timingSafeCompare(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export async function GET(request: NextRequest) {
  const { allowed, retryAfter } = rateLimit(getClientKey(request), 10, 60_000);
  if (!allowed) {
    return NextResponse.json(
      { error: "Too many requests. Please try again later." },
      { status: 429, headers: { "Retry-After": String(retryAfter) } },
    );
  }

  const { searchParams } = new URL(request.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state");

  const cookieState = request.cookies.get("oauth_state")?.value;
  if (!code || !state || !cookieState || !timingSafeCompare(state, cookieState)) {
    return NextResponse.json({ error: "Invalid OAuth state" }, { status: 400 });
  }

  const tokenRes = await fetch(${UPPER}_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.${UPPER}_CLIENT_ID,
      client_secret: env.${UPPER}_CLIENT_SECRET,
      grant_type: "authorization_code",
      code,
      redirect_uri: env.${UPPER}_REDIRECT_URI,
    }).toString(),
  });
  if (!tokenRes.ok) {
    const detail = await tokenRes.text().catch(() => "");
    console.error("${C} token exchange failed:", tokenRes.status, detail);
    return NextResponse.json({ error: "Token exchange failed" }, { status: 502 });
  }
  const tokenData = (await tokenRes.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;${dynamicHostTokenField}
  };
  const { access_token, refresh_token, expires_in } = tokenData;
  if (!access_token) {
    return NextResponse.json({ error: "Token exchange returned no access token" }, { status: 502 });
  }
  const expiry = expires_in ? new Date(Date.now() + expires_in * 1000).toISOString() : undefined;
${resolutionBlock}

  const store = create${C}TokenStore();
  await store.saveConnection({
    userId,
    platformSite,
    platformProject: "",
    token: {
      accessToken: access_token,
      refreshToken: refresh_token,
      expiry,
      tokenType: "bearer",
    },
  });

  const sessionToken = crypto.randomBytes(32).toString("hex");
  const sessionExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await store.createSession(userId, sessionToken, sessionExpiry);

  const response = NextResponse.redirect(
    new URL("/?${platform}=connected", env.NEXT_PUBLIC_APP_URL ?? request.url),
  );
  response.cookies.delete("oauth_state");
  response.cookies.set("${platform}_session", sessionToken, {
    httpOnly: true,
    secure: true,
    sameSite: "none",
    path: "/",
    expires: sessionExpiry,
  });
  return response;
}
`;
}

function genRefreshRoute(platform: string) {
  return `import { rateLimit } from "@mp/shared";
import { type NextRequest, NextResponse } from "next/server";

import { get${toPascal(platform)}UserIdFromSession } from "@/helpers/${platform}UserId";
import { authStrategy } from "@/lib/authStrategy";

export async function POST(request: NextRequest) {
  const userId = await get${toPascal(platform)}UserIdFromSession(request);
  if (!userId) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const limitKey = \`refresh:\${userId}\`;
  const { allowed, retryAfter } = rateLimit(limitKey, 30, 60_000);
  if (!allowed) {
    return NextResponse.json(
      { error: "Too many requests. Please try again later." },
      { status: 429, headers: { "Retry-After": String(retryAfter) } },
    );
  }

  await authStrategy.getValidToken(userId);
  return NextResponse.json({ ok: true });
}
`;
}

function genSitesRoute(platform: string) {
  return `import { NextResponse } from "next/server";

// TODO: Return the list of ${platform} sites/orgs the user has access to.
export async function GET() {
  return NextResponse.json({ resources: [], selectedSite: null, selectedProject: null });
}
`;
}

function genSelectSiteRoute(platform: string) {
  return `import { NextRequest, NextResponse } from "next/server";

// TODO: Persist the user's selected ${platform} site.
export async function POST(req: NextRequest) {
  const { siteId } = (await req.json()) as { siteId: string };
  void siteId;
  return NextResponse.json({ ok: true });
}
`;
}

function genProjectsRoute(_platform: string) {
  return `import { NextRequest } from "next/server";

import { withAdapter } from "@/lib/platformRoute";

export async function GET(request: NextRequest) {
  const siteId = request.nextUrl.searchParams.get("siteId")?.trim() || undefined;
  return withAdapter(request, (adapter) => adapter.getProjects(siteId), { emptyOnNoAuth: true });
}
`;
}

function genSelectProjectRoute(platform: string) {
  return `import { NextRequest, NextResponse } from "next/server";

// TODO: Persist the user's selected ${platform} project.
export async function POST(req: NextRequest) {
  const { projectKey } = (await req.json()) as { projectKey: string };
  void projectKey;
  return NextResponse.json({ ok: true });
}
`;
}

function genSetupRoute(platform: string, hasMappings: boolean) {
  const C = toPascal(platform);
  const typeImports = hasMappings
    ? "PlatformSetupResponse, UpsertPlatformSetupPayload"
    : "PlatformSetupMapping, PlatformSetupResponse, UpsertPlatformSetupPayload";
  const serviceImports = hasMappings
    ? `  getUserSetup,
  getUserSetupMappings,
  hasUserConnection,
  getUserConnection,
  upsertUserSetup,`
    : `  getUserSetup,
  hasUserConnection,
  getUserConnection,
  upsertUserSetup,`;
  const loadSetup = hasMappings
    ? "const [setup, mappings] = await Promise.all([getUserSetup(userId), getUserSetupMappings(userId)]);"
    : `const setup = await getUserSetup(userId);
    const mappings: PlatformSetupMapping[] = [];`;
  return `import type { ${typeImports} } from "@mp/task-core";
import { NextRequest, NextResponse } from "next/server";

import { get${C}UserIdFromSession } from "@/helpers/${platform}UserId";
import {
${serviceImports}
} from "@/services/${platform}SetupService";

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const userId = await get${C}UserIdFromSession(request);
    if (!userId) return NextResponse.json<PlatformSetupResponse>({ connected: false, setup: null, mappings: [] });

    const connected = await hasUserConnection(userId);
    if (!connected) return NextResponse.json<PlatformSetupResponse>({ connected: false, setup: null, mappings: [] });

    ${loadSetup}
    return NextResponse.json<PlatformSetupResponse>({ connected: true, setup, mappings });
  } catch (error) {
    console.error("Failed to fetch setup:", error);
    return NextResponse.json({ error: "Failed to fetch setup." }, { status: 500 });
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const userId = await get${C}UserIdFromSession(request);
    if (!userId) return NextResponse.json({ error: "Not authenticated." }, { status: 401 });

    let body: UpsertPlatformSetupPayload;
    try {
      body = (await request.json()) as UpsertPlatformSetupPayload;
    } catch {
      return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
    }

    const hasScopeSelections =
      body.scopeSelections && Object.keys(body.scopeSelections).length > 0;
    if (!hasScopeSelections || !body.taskListScopeLevelId) {
      return NextResponse.json(
        { error: "Missing required fields: scopeSelections and taskListScopeLevelId." },
        { status: 400 },
      );
    }

    const connection = await getUserConnection(userId);
    const setup = await upsertUserSetup(userId, connection.connectionId, body);
    return NextResponse.json(setup, { status: 200 });
  } catch (error) {
    console.error("Failed to save setup:", error);
    return NextResponse.json({ error: "Failed to save setup." }, { status: 500 });
  }
}
`;
}

function genSetupMappingsRoute(platform: string) {
  const C = toPascal(platform);
  return `import type { UpsertPlatformSetupMappingsPayload } from "@mp/task-core";
import { NextRequest, NextResponse } from "next/server";

import { get${C}UserIdFromSession } from "@/helpers/${platform}UserId";
import { getUserConnection, getUserSetupMappings, upsertUserSetupMappings } from "@/services/${platform}SetupService";

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const userId = await get${C}UserIdFromSession(request);
    if (!userId) return NextResponse.json({ error: "Not authenticated." }, { status: 401 });
    const mappings = await getUserSetupMappings(userId);
    return NextResponse.json(mappings);
  } catch (error) {
    console.error("Failed to fetch setup mappings:", error);
    return NextResponse.json({ error: "Failed to fetch setup mappings." }, { status: 500 });
  }
}

export async function PUT(request: NextRequest): Promise<NextResponse> {
  try {
    const userId = await get${C}UserIdFromSession(request);
    if (!userId) return NextResponse.json({ error: "Not authenticated." }, { status: 401 });

    let body: UpsertPlatformSetupMappingsPayload;
    try {
      body = (await request.json()) as UpsertPlatformSetupMappingsPayload;
    } catch {
      return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
    }

    if (!Array.isArray(body?.mappings)) {
      return NextResponse.json({ error: "Body must contain a 'mappings' array." }, { status: 400 });
    }

    for (const m of body.mappings) {
      if (!m.externalResourceId || !m.projectId || !m.projectKey) {
        return NextResponse.json(
          { error: "Each mapping must include externalResourceId, projectId, and projectKey." },
          { status: 400 },
        );
      }
    }

    const connection = await getUserConnection(userId);
    const mappings = await upsertUserSetupMappings(userId, connection.connectionId, body.mappings);
    return NextResponse.json(mappings);
  } catch (error) {
    console.error("Failed to update setup mappings:", error);
    return NextResponse.json({ error: "Failed to update setup mappings." }, { status: 500 });
  }
}
`;
}

function genSetupCompleteRoute(platform: string) {
  const C = toPascal(platform);
  return `import { NextRequest, NextResponse } from "next/server";

import { get${C}UserIdFromSession } from "@/helpers/${platform}UserId";
import { completeUserSetup, getUserSetup } from "@/services/${platform}SetupService";

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const userId = await get${C}UserIdFromSession(request);
    if (!userId) return NextResponse.json({ error: "Not authenticated." }, { status: 401 });

    const setup = await getUserSetup(userId);
    if (!setup) {
      return NextResponse.json(
        { error: "Setup record not found. Complete setup configuration first." },
        { status: 404 },
      );
    }

    await completeUserSetup(userId);
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Failed to complete setup:", error);
    return NextResponse.json({ error: "Failed to complete setup." }, { status: 500 });
  }
}
`;
}

function genIssuesRoute(_platform: string) {
  return `import type { CreateTaskPayload } from "@mp/task-core";
import { NextRequest, NextResponse } from "next/server";

import { withAdapter } from "@/lib/platformRoute";
import { createIssueSchema, parseBody } from "@/lib/schemas/route-schemas";

function getFiltersFromRequest(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const status = searchParams.getAll("status").filter((s) => s.trim() !== "");
  const priority = searchParams.getAll("priority").filter((p) => p.trim() !== "");
  const assignee = searchParams.getAll("assignee").filter((a) => a.trim() !== "");

  if (status.length === 0 && priority.length === 0 && assignee.length === 0) return undefined;
  return {
    ...(status.length > 0 && { status }),
    ...(priority.length > 0 && { priority }),
    ...(assignee.length > 0 && { assignee }),
  };
}

export async function GET(request: NextRequest) {
  const projectKey = request.nextUrl.searchParams.get("projectKey");
  const cursor =
    request.nextUrl.searchParams.get("cursor") ??
    request.nextUrl.searchParams.get("nextPageToken") ??
    undefined;
  const filters = getFiltersFromRequest(request);

  if (!projectKey?.trim()) {
    return NextResponse.json(
      { error: "Missing required query parameter: projectKey" },
      { status: 400 },
    );
  }

  return withAdapter(request, (adapter) =>
    adapter.getTasks(projectKey.trim(), cursor?.trim() || undefined, filters),
  );
}

export async function POST(request: NextRequest) {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const parsed = parseBody(createIssueSchema, raw);
  if (!parsed.ok) return parsed.response;

  const { projectId, summary, description, priority, assignee, dueDate, parentIssueKey } =
    parsed.data;

  const payload: CreateTaskPayload = {
    projectId,
    issueTypeId: "task",
    summary: summary.trim(),
    ...(description != null && { description: description.trim() || undefined }),
    ...(priority != null && { priority: priority.trim() || undefined }),
    ...(assignee != null && { assignee: assignee.trim() || undefined }),
    ...(dueDate != null && { dueDate: dueDate.trim() || undefined }),
    ...(parentIssueKey != null &&
      parentIssueKey.trim() && { parentIssueKey: parentIssueKey.trim() }),
  };

  return withAdapter(request, (adapter) => adapter.createTask(payload));
}
`;
}

function genIssueRoute(_platform: string) {
  return `import { NextRequest } from "next/server";

import { withAdapter } from "@/lib/platformRoute";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ issueIdOrKey: string }> },
) {
  const { issueIdOrKey } = await params;
  return withAdapter(request, (adapter) => adapter.getTask(issueIdOrKey));
}

// TODO: Add PATCH handler to update a task (validate body, call adapter.updateTask).
// TODO: Add DELETE handler to delete a task (call adapter.deleteTask, return status).
`;
}

function genTransitionsRoute(_platform: string) {
  return `import { NextRequest, NextResponse } from "next/server";

import { withAdapter } from "@/lib/platformRoute";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ issueIdOrKey: string }> },
) {
  const { issueIdOrKey } = await params;
  return withAdapter(request, async (adapter) => {
    const transitions = await adapter.getTransitions(issueIdOrKey);
    return { transitions };
  });
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ issueIdOrKey: string }> },
) {
  const { issueIdOrKey } = await params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }
  const { transitionId } = body as Record<string, unknown>;
  if (!transitionId || typeof transitionId !== "string") {
    return NextResponse.json({ error: "transitionId is required." }, { status: 400 });
  }
  return withAdapter(request, async (adapter) => {
    await adapter.changeStatus(issueIdOrKey, transitionId);
    return { success: true };
  });
}
`;
}

function genIssueTypesRoute(_platform: string) {
  return `import { NextRequest } from "next/server";

import { withAdapter } from "@/lib/platformRoute";

export async function GET(request: NextRequest) {
  const projectId = request.nextUrl.searchParams.get("projectId") ?? "";
  return withAdapter(request, (adapter) => adapter.getIssueTypes(projectId));
}
`;
}

function genPrioritiesRoute(_platform: string) {
  return `import { NextRequest } from "next/server";

import { withAdapter } from "@/lib/platformRoute";

export async function GET(request: NextRequest) {
  const projectId = request.nextUrl.searchParams.get("projectId") ?? "";
  if (projectId) {
    return withAdapter(request, (adapter) => adapter.getProjectPriorities(projectId));
  }
  return withAdapter(request, (adapter) => adapter.getPriorities());
}
`;
}

function genAssigneesRoute(_platform: string) {
  return `import { NextRequest } from "next/server";

import { withAdapter } from "@/lib/platformRoute";

export async function GET(request: NextRequest) {
  const projectIdOrKey = request.nextUrl.searchParams.get("projectIdOrKey") ?? "";
  const query = request.nextUrl.searchParams.get("query") ?? undefined;
  return withAdapter(request, (adapter) => adapter.getAssignees({ projectIdOrKey, query }));
}
`;
}

function genCurrentUserRoute(_platform: string) {
  return `import { NextRequest } from "next/server";

import { withAdapter } from "@/lib/platformRoute";

export async function GET(request: NextRequest) {
  return withAdapter(request, (adapter) => adapter.getCurrentUser());
}
`;
}

function genStatusesRoute(_platform: string) {
  return `import { NextRequest } from "next/server";

import { withAdapter } from "@/lib/platformRoute";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ projectKey: string }> },
) {
  const { projectKey } = await params;
  return withAdapter(request, (adapter) => adapter.getProjectStatuses(projectKey));
}
`;
}

function genCommentsRoute(_platform: string) {
  return `import { NextRequest } from "next/server";

import { withAdapter } from "@/lib/platformRoute";

export async function GET(request: NextRequest) {
  const issueIdOrKey = request.nextUrl.searchParams.get("issueIdOrKey") ?? "";
  return withAdapter(request, (adapter) => adapter.getComments(issueIdOrKey));
}

export async function POST(request: NextRequest) {
  const payload = (await request.json()) as import("@mp/task-core").AddCommentPayload;
  return withAdapter(request, (adapter) => adapter.createComment(payload));
}
`;
}

function genPermissionsRoute(_platform: string) {
  return `import { NextRequest } from "next/server";

import { withAdapter } from "@/lib/platformRoute";

export async function GET(request: NextRequest) {
  const permission = request.nextUrl.searchParams.get("permission") ?? "";
  const issueKey = request.nextUrl.searchParams.get("issueKey") ?? undefined;
  const projectKey = request.nextUrl.searchParams.get("projectKey") ?? undefined;
  return withAdapter(request, async (adapter) => {
    const hasPermission = await adapter.getPermission(permission, { issueKey, projectKey });
    return { hasPermission };
  });
}
`;
}

function genUploadAttachmentsRoute(_platform: string) {
  return `import { NextRequest, NextResponse } from "next/server";

import { withAdapter } from "@/lib/platformRoute";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ issueIdOrKey: string }> },
) {
  const { issueIdOrKey } = await params;
  const formData = await request.formData();
  const file = formData.get("file");
  if (!file || !(file instanceof File)) {
    return NextResponse.json(
      { error: "Missing or invalid file in form (field: file)" },
      { status: 400 },
    );
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  return withAdapter(request, async (adapter) => {
    await adapter.addAttachment(issueIdOrKey, {
      buffer,
      fileName: file.name,
      mimeType: file.type || "application/octet-stream",
    });
    return { success: true };
  });
}
`;
}

function genAttachmentRoute(_platform: string) {
  return `import { NextRequest } from "next/server";

import { withAdapter } from "@/lib/platformRoute";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ attachmentId: string }> },
) {
  const { attachmentId } = await params;
  return withAdapter(request, (adapter) => adapter.getAttachmentContent(attachmentId));
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ attachmentId: string }> },
) {
  const { attachmentId } = await params;
  return withAdapter(request, async (adapter) => {
    await adapter.deleteAttachment(attachmentId);
    return null;
  });
}
`;
}

function genParseRequirementsRoute(_platform: string) {
  return `import { NextRequest, NextResponse } from "next/server";

// TODO: Call your AI service to parse requirements text into a work breakdown draft.
export async function POST(req: NextRequest) {
  void req;
  return NextResponse.json({ draftId: "" });
}
`;
}

function genWorkbreakdownRoute(_platform: string) {
  return `import { NextRequest, NextResponse } from "next/server";

// TODO: POST to create a new work breakdown draft; GET to list drafts.
export async function POST(req: NextRequest) {
  void req;
  return NextResponse.json({ draftId: "" });
}

export async function GET() {
  return NextResponse.json([]);
}
`;
}

function genWorkbreakdownDraftRoute(_platform: string) {
  return `import { NextRequest, NextResponse } from "next/server";

// TODO: GET returns the draft; PATCH applies an operation (updateNode, deleteNode, addChild).
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ draftId: string }> },
) {
  const { draftId } = await params;
  void draftId;
  return NextResponse.json({ draftId, items: [] });
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ draftId: string }> },
) {
  const { draftId } = await params;
  void draftId;
  void req;
  return NextResponse.json({ ok: true });
}
`;
}

function genWorkbreakdownPublishRoute(_platform: string) {
  return `import { NextRequest, NextResponse } from "next/server";

// TODO: Create platform issues from the draft items in order (parents first).
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ draftId: string }> },
) {
  const { draftId } = await params;
  void draftId;
  void req;
  return NextResponse.json({ draftId, created: [], errors: [], status: "completed" });
}
`;
}
