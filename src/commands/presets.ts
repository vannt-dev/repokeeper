import type { Io } from "../cli.js";
import type { HealthConfig, ModulesConfig, RepokeeperConfig } from "../config/types.js";
import { CI_RESULT_CHECK } from "../github/checks.js";
import type { ModuleContext, Output } from "../model.js";

export const PRESETS = ["essential", "standard", "strict"] as const;
export type Preset = (typeof PRESETS)[number];

/** One line per preset, for the usage text and the interactive question. */
export const PRESET_SUMMARY: Record<Preset, string> = {
  essential: "editor settings, .gitignore and CI only",
  standard: "everything except the drift check (the default)",
  strict: "everything, the drift check, and branch protection (with a required review on GitHub)",
};

type ModuleId = keyof ModulesConfig;
/** The order the modules are offered in: files first, then the automation built on them. */
export const MODULE_IDS: ModuleId[] = [
  "editorconfig",
  "gitignore",
  "commits",
  "hooks",
  "ci",
  "release",
  "deps",
  "health",
  "drift",
  "autoupdate",
  "security",
  "cache_cleanup",
  "automerge",
  "publish",
  "workflow_lint",
  "scorecard",
];

/**
 * Applies a preset to a freshly built default configuration.
 *
 * A preset only switches on what works in every repository. Code scanning (`modules.security`) is in no
 * preset: it is free on a public repository and needs GitHub Code Security on a private one, where a
 * preset would otherwise leave a failing workflow behind. The cache cleanup (`modules.cache_cleanup`) is in
 * none either: it deletes things, so it is yours to ask for. Nor is auto-merge of dependency updates
 * (`modules.automerge`): merging without a person is a choice the repository's owner makes. Under
 * `strict` it still waits for the review the ruleset requires, since neither the workflow nor Renovate
 * approves.
 * Nor is publishing (`modules.publish`): it needs a trusted publisher set up on the registry first, and
 * not every package is meant to be public. Nor is the workflow lint (`modules.workflow_lint`): on a repository
 * with workflows of its own it fails until their findings are fixed, so it is switched on when that work is planned.
 * Nor is the OpenSSF Scorecard (`modules.scorecard`): it publishes the repository's results to a public
 * API, which only a public repository can do, and is the owner's choice to make.
 */
export function applyPreset(config: RepokeeperConfig, preset: Preset): RepokeeperConfig {
  if (preset === "standard") return config;
  if (preset === "essential") {
    return {
      ...config,
      modules: {
        ...config.modules,
        commits: false,
        hooks: false,
        release: false,
        deps: false,
        drift: false,
        autoupdate: false,
        security: false,
        cache_cleanup: false,
        automerge: false,
        publish: false,
        workflow_lint: false,
        scorecard: false,
        health: false,
      },
    };
  }
  const strict: RepokeeperConfig = { ...config, modules: { ...config.modules, drift: true } };
  // settings of the repository itself; they take effect with `repokeeper github apply` / `gitlab apply`
  if (config.platform === "github") {
    strict.github = {
      ...config.github,
      security: { dependabot_alerts: true, dependabot_security_updates: true },
      protect: {
        require_pull_request: true,
        required_approvals: 1,
        allow_force_push: false,
        // the job of ci.yml that waits for every other one; without ci.yml, no check to require
        ...(config.modules.ci ? { required_checks: [CI_RESULT_CHECK] } : {}),
      },
    };
  } else {
    strict.gitlab = {
      ...config.gitlab,
      // GitLab refuses every merge while a merge request has no pipeline, so only with CI
      ...(config.modules.ci ? { merge: { ...config.gitlab?.merge, pipeline_must_succeed: true } } : {}),
      // not `push: none`: the release job pushes its commit, with a Maintainer's token.
      // Approvals are a paid-tier setting, so there is no required review here.
      protect: { push: "maintainers", merge: "maintainers", allow_force_push: false },
    };
  }
  return strict;
}

/** The files each module would write to, so a question about it can name them. */
function filesByModule(outputs: Output[]): Map<string, string[]> {
  const files = new Map<string, Set<string>>();
  for (const output of outputs) {
    // one line per file, however many of its keys or blocks the module manages
    files.set(output.module, (files.get(output.module) ?? new Set()).add(output.path));
  }
  return new Map([...files].map(([module, paths]) => [module, [...paths].sort()]));
}

/** The drift check is a job of the CI workflow, planned by the ci module. */
const plannedBy = (module: ModuleId) => (module === "drift" ? "ci" : module);

/**
 * Asks, module by module, whether to apply it, naming the files it would write. The answer that
 * Enter gives is the preset's.
 *
 * @param plan Plans the outputs for a configuration; called with every module switched on, so that
 *   a module the preset leaves out can still say what it would add.
 */
export async function chooseModules(
  config: RepokeeperConfig,
  health: HealthConfig,
  plan: (config: RepokeeperConfig) => Promise<{ ctx: ModuleContext; outputs: Output[] }>,
  io: Io & { confirm: NonNullable<Io["confirm"]> },
): Promise<RepokeeperConfig> {
  const everything: RepokeeperConfig = {
    ...config,
    modules: {
      editorconfig: true,
      commits: true,
      hooks: true,
      ci: true,
      release: true,
      deps: true,
      gitignore: true,
      drift: true,
      autoupdate: true,
      security: true,
      cache_cleanup: true,
      automerge: true,
      publish: true,
      workflow_lint: true,
      scorecard: true,
      health,
    },
  };
  const files = filesByModule((await plan(everything)).outputs);
  const modules = { ...config.modules };
  io.out("Choose what to apply. Enter keeps the answer in capitals.");
  for (const id of MODULE_IDS) {
    const listed =
      id === "drift"
        ? [".github/workflows/ci.yml (a job that fails a pull request when a managed file was edited by hand)"]
        : (files.get(plannedBy(id)) ?? []);
    if (listed.length === 0) continue;
    const shown = listed.length > 6 ? [...listed.slice(0, 6), `and ${listed.length - 6} more`] : listed;
    io.out("");
    io.out(`${id}:`);
    for (const file of shown) io.out(`  ${file}`);
    const wanted = await io.confirm(`Apply ${id}?`, Boolean(modules[id]));
    if (id === "health") modules.health = wanted ? health : false;
    else modules[id] = wanted;
  }
  io.out("");
  return { ...config, modules };
}
