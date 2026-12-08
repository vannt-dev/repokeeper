import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Ajv, type ErrorObject } from "ajv";
import { parseDocument, stringify } from "yaml";
import { ConfigError } from "../errors.js";
import type { GitHubApi } from "../github/api.js";
import { checkContext } from "../github/settings.js";
import { type ConfigSource, locate, mergeData, readSource, resolveSources } from "./extends.js";
import { configSchema } from "./schema.js";
import type { ModulesConfig, RepokeeperConfig } from "./types.js";

export const CONFIG_FILE = ".repokeeper.yml";

const validate = new Ajv({ allErrors: false }).compile(configSchema);

export async function loadConfig(root: string, api?: GitHubApi): Promise<RepokeeperConfig> {
  let text: string;
  try {
    text = await readFile(join(root, CONFIG_FILE), "utf8");
  } catch {
    throw new ConfigError(`${CONFIG_FILE} not found; run \`repokeeper init\` first`);
  }
  return finishConfig(await resolveSources(root, readSource(text, CONFIG_FILE), api));
}

/** A `.repokeeper.yml` on its own; one with `extends` is read by `loadConfig`, which can find the files it names. */
export function parseConfig(text: string): RepokeeperConfig {
  const source = readSource(text, CONFIG_FILE);
  if (source.extends.length > 0) {
    throw new ConfigError(`${locate([source], ["extends"])}: extends is resolved only when the file is read from disk`);
  }
  return finishConfig([source]);
}

/** Merges the files, the repository's own last, and validates the result. */
function finishConfig(sources: ConfigSource[]): RepokeeperConfig {
  const data = sources.map((source) => source.data).reduce((merged, next) => mergeData(merged, next));
  if (!validate(data)) {
    // under anyOf (health: false or a mapping) the error inside the mapping says more than "not false"
    const errors = validate.errors ?? [];
    const error = errors.reduce((a, b) => (pathOf(b).length > pathOf(a).length ? b : a)) as ErrorObject;
    const path = pathOf(error);
    throw new ConfigError(`${locate(sources, path)}: ${describe(error, path)}`);
  }
  const typed = data as Partial<RepokeeperConfig> &
    Pick<RepokeeperConfig, "schema" | "standard" | "platform" | "stacks">;
  const other = typed.platform === "gitlab" ? "github" : "gitlab";
  if (typed[other] !== undefined) {
    throw new ConfigError(`${locate(sources, [other])}: ${other} is not used on the ${typed.platform} platform`);
  }
  const skipped = typed.github?.ci?.skip_when_only;
  const protect = typed.github?.protect;
  if (skipped && protect) {
    // a skipped job that calls a reusable workflow reports only its own name, never the checks inside it
    const gated = protect.required_checks
      ?.map(checkContext)
      .find((check) => typed.stacks.some((stack) => check === stack || check.startsWith(`${stack} / `)));
    if (gated) {
      throw new ConfigError(
        `${locate(sources, ["github", "protect", "required_checks"])}: required_checks names ` +
          `"${gated}", a stack job that github.ci.skip_when_only skips on docs-only pull requests; ` +
          "such a pull request would wait for it forever",
      );
    }
  }
  const prefixes = (typed.github?.autolinks ?? []).map((link) => link.key_prefix);
  const repeated = prefixes.find((prefix, i) => prefixes.indexOf(prefix) !== i);
  if (repeated !== undefined) {
    throw new ConfigError(
      `${locate(sources, ["github", "autolinks"])}: autolinks names the key_prefix "${repeated}" twice; ` +
        "a repository has one autolink for each",
    );
  }
  const deps = typed.modules?.deps;
  if (typeof deps === "object") {
    const at = (key: string) => locate(sources, ["modules", "deps", key]);
    if (typed.platform === "gitlab" && deps.tool === "dependabot") {
      throw new ConfigError(`${at("tool")}: modules.deps.tool: Dependabot runs on GitHub only; GitLab uses renovate`);
    }
    if (
      (deps.tool ?? (typed.platform === "gitlab" ? "renovate" : "dependabot")) === "dependabot" &&
      deps.extends?.length
    ) {
      throw new ConfigError(
        `${at("extends")}: modules.deps.extends lists Renovate presets; add tool: renovate to use them`,
      );
    }
  }
  const renovate = typeof deps === "object" && deps.tool === "renovate";
  if (typed.modules?.automerge === true && typed.github?.merge?.auto_merge === false && !renovate) {
    // the workflow would fail on every Dependabot pull request; Renovate merges by itself
    throw new ConfigError(
      `${locate(sources, ["github", "merge", "auto_merge"])}: github.merge.auto_merge is false, ` +
        "but modules.automerge needs auto-merge allowed; remove the line, or switch the module off",
    );
  }
  return withDefaults(typed);
}

export function renderConfig(config: RepokeeperConfig): string {
  // written only when on: a file without the line is one every earlier repokeeper reads as well
  const { autoupdate, security, cache_cleanup, automerge, publish, workflow_lint, scorecard, ...modules } =
    config.modules;
  const asked = {
    ...(autoupdate ? { autoupdate } : {}),
    ...(security ? { security } : {}),
    ...(cache_cleanup ? { cache_cleanup } : {}),
    ...(automerge ? { automerge } : {}),
    ...(publish ? { publish } : {}),
    ...(workflow_lint ? { workflow_lint } : {}),
    ...(scorecard ? { scorecard } : {}),
  };
  const written = {
    ...config,
    modules: Object.keys(asked).length > 0 ? orderedModules({ ...modules, ...asked }) : modules,
  };
  return `# repokeeper configuration: https://github.com/vannt-dev/repokeeper\n${stringify(written)}`;
}

/** The module switches with `health`, the one that is a block, last. */
function orderedModules<T extends Pick<ModulesConfig, "health">>(modules: T): T {
  const { health, ...flags } = modules;
  return { ...flags, health } as T;
}

/**
 * Rewrites `standard:` in place, keeping every comment and the rest of the layout. The value is
 * edited as text: a round trip through the yaml library re-renders the rest of the file
 * (`[a, b]` becomes `[ a, b ]`).
 */
export function setStandard(text: string, version: string): string {
  const line = /^(standard:[ \t]*)(["']?)[^\s"'#]+\2(?=[ \t]*(?:#.*)?\r?$)/m;
  if (line.test(text)) return text.replace(line, `$1$2${version}$2`);
  const doc = parseDocument(text);
  doc.set("standard", version);
  return doc.toString({ flowCollectionPadding: false });
}

function withDefaults(
  data: Partial<RepokeeperConfig> & Pick<RepokeeperConfig, "schema" | "standard" | "platform" | "stacks">,
): RepokeeperConfig {
  const modules = (data.modules ?? {}) as Partial<ModulesConfig>;
  if (modules.health === undefined) {
    throw new ConfigError(
      `${CONFIG_FILE}: modules.health is required; set it to false to leave community health files alone`,
    );
  }
  const config: RepokeeperConfig = {
    schema: data.schema,
    standard: data.standard,
    platform: data.platform,
    stacks: data.stacks,
    modules: {
      editorconfig: modules.editorconfig ?? true,
      commits: modules.commits ?? true,
      hooks: modules.hooks ?? true,
      ci: modules.ci ?? true,
      release: modules.release ?? true,
      deps: modules.deps ?? true,
      gitignore: modules.gitignore ?? true,
      drift: modules.drift ?? false,
      autoupdate: modules.autoupdate ?? false,
      security: modules.security ?? false,
      cache_cleanup: modules.cache_cleanup ?? false,
      automerge: modules.automerge ?? false,
      publish: modules.publish ?? false,
      workflow_lint: modules.workflow_lint ?? false,
      scorecard: modules.scorecard ?? false,
      health: modules.health,
    },
    owned: data.owned ?? [],
    stack_options: data.stack_options ?? {},
  };
  if (data.github !== undefined) config.github = data.github;
  if (data.gitlab !== undefined) config.gitlab = data.gitlab;
  return config;
}

function pathOf(error: ErrorObject): (string | number)[] {
  const segments: (string | number)[] = error.instancePath
    .split("/")
    .slice(1)
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"))
    .map((s) => (/^\d+$/.test(s) ? Number(s) : s));
  if (error.keyword === "additionalProperties") {
    segments.push((error.params as { additionalProperty: string }).additionalProperty);
  }
  return segments;
}

function describe(error: ErrorObject, path: (string | number)[]): string {
  const name = path.length > 0 ? path.join(".") : "(root)";
  if (error.keyword === "additionalProperties") return `${name} is not a known key`;
  if (error.keyword === "enum") {
    const allowed = (error.params as { allowedValues: unknown[] }).allowedValues;
    return `${name} must be one of: ${allowed.join(", ")}`;
  }
  return `${name} ${error.message ?? "is invalid"}`;
}
