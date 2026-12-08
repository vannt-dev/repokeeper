import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import type { Io } from "../cli.js";
import { depsSettings } from "../config/types.js";
import { duplicateTestRuns } from "../duplicates.js";
import { crlfTrackedFiles } from "../git.js";
import { describeOutput, type ModuleContext, nodeAtRoot, type Output } from "../model.js";
import { publishPlan, type Registry } from "../modules/publish.js";
import { overriddenAttributes } from "../sync/attributes.js";
import type { RemovalAction } from "../sync/decide.js";
import type { SyncResult } from "../sync/sync.js";
import { TOOL_VERSIONS } from "../version.js";

const AUTOMERGE_WORKFLOW = ".github/workflows/automerge.yml";
const SCORECARD_WORKFLOW = ".github/workflows/scorecard.yml";

/** What to enter on the registry once, so that it takes the release workflow's word for who publishes. */
function trustedPublisherStep(ctx: ModuleContext, registry: Registry): string {
  const repo = ctx.repo.owner ? `${ctx.repo.owner}/${ctx.repo.name}` : "this repository";
  const where = registry === "npm" ? "npmjs.com (allow npm publish)" : "pypi.org (environment left empty)";
  return `add a trusted publisher on ${where}: repository ${repo}, workflow release.yml, exactly; until then the publish job fails`;
}

export interface CommandOptions {
  dryRun: boolean;
  force: boolean;
  adopt: string[];
  adoptAll: boolean;
  accept: string[];
  stacks: import("../config/types.js").StackId[];
  relock: boolean;
  json: boolean;
  yes: boolean;
  /** Which parts of the standard a new repository starts with (init). */
  preset?: import("./presets.js").Preset;
  /** Ask which modules to apply and confirm before writing (init). */
  interactive?: boolean;
  /** Folder to write the reusable workflows to instead of this repository (eject). */
  to?: string;
  /** Folder of each stack given as `--stack id:folder` (init). */
  stackDirectories?: Partial<Record<import("../config/types.js").StackId, string>>;
  /** User or organization whose repositories to read (github status). */
  owner?: string;
  /** List every repository, not only those that need attention (github status). */
  all?: boolean;
  /** Include forks (github status). */
  forks?: boolean;
  /** Exit 1 when a repository needs attention (github status). */
  exitCode?: boolean;
  /** Platform to use instead of detection from the origin remote (init). */
  platform?: import("../config/types.js").PlatformId;
}

/** How to name the output under `owned`: the path, or `path#key` for one key of a shared file. */
function ownedName(output: Output): string {
  if (output.kind === "yaml" || output.kind === "json") return `"${output.path}#${output.keyPath.join(".")}"`;
  if (output.kind === "block") return `"${output.path}#${output.id}"`;
  return "it";
}

const HINTS: Record<string, (output: Output) => string> = {
  conflict: (o) =>
    `edited locally; take repokeeper's version with --accept ${o.path}, or add ${ownedName(o)} to owned in .repokeeper.yml`,
  unmanaged: (o) =>
    `exists and is not managed; let repokeeper manage it with --adopt ${o.path}, or add ${ownedName(o)} to owned`,
};

const REMOVAL_NOTES: Partial<Record<RemovalAction, string>> = {
  "orphan-edited": " (no longer generated, but edited locally; left in place)",
  left: " (no longer generated; left for the tools that use it, delete it if none do)",
};

export function printResult(io: Io, result: SyncResult): void {
  let unchanged = 0;
  for (const { output, action } of result.decisions) {
    if (action === "unchanged") {
      unchanged++;
      continue;
    }
    const hint = HINTS[action]?.(output);
    io.out(`${action.padEnd(10)} ${describeOutput(output)}${hint ? ` (${hint})` : ""}`);
  }
  for (const { entry, action } of result.removals) {
    if (action === "gone" || action === "release") continue;
    const label = action === "orphan-edited" ? "kept" : action;
    const note = REMOVAL_NOTES[action] ?? "";
    io.out(`${label.padEnd(10)} ${entry.target.path}${note}`);
  }
  io.out(`${unchanged} output(s) already match the standard`);
}

const WROTE: string[] = ["create", "write", "adopt"];

/** Files Biome (2.6 and later) or Prettier would format: a formatted copy no longer matches what check expects. */
const FORMATTED = /\.(m?js|cjs|json|jsonc|md|ya?ml)$/;

/** Said when such a file is new: the formatter has to leave repokeeper's files, and its lock, alone. */
function formatterStep(ctx: ModuleContext, result: SyncResult): string | null {
  const jobs = ctx.stacks.filter((stack) => stack.id === "node" && !stack.directory).flatMap((stack) => stack.staged);
  const tool = jobs.some((job) => job.name === "node:biome")
    ? "Biome"
    : jobs.some((job) => job.name === "node:prettier")
      ? "Prettier"
      : null;
  if (!tool) return null;
  const paths = result.decisions
    .filter((d) => (d.output.kind === "file" || d.output.kind === "seed") && d.action === "create")
    .map((d) => d.output.path)
    .filter((path) => FORMATTED.test(path));
  if (paths.length === 0) return null;
  const why = `${tool} would reformat files repokeeper owns, and \`repokeeper check\` would then report them as edited`;
  return tool === "Biome"
    ? `${why}; add ${[...paths, ".repokeeper"].map((p) => `"!${p}"`).join(", ")} to files.includes in biome.json`
    : `${why}; add ${[...paths, ".repokeeper/"].join(", ")} to .prettierignore`;
}

/** What the user still has to do after a write: install the hooks or the dependencies, renormalize line endings. */
export async function nextSteps(root: string, ctx: ModuleContext, result: SyncResult): Promise<string[]> {
  const steps: string[] = [];
  const wrote = (path: string) => result.decisions.some((d) => d.output.path === path && WROTE.includes(d.action));
  if (ctx.config.modules.hooks && wrote("lefthook.yml")) {
    steps.push(
      nodeAtRoot(ctx.stacks)
        ? "install dependencies; this installs the git hooks"
        : `run \`npx --yes lefthook@${TOOL_VERSIONS.lefthook} install\` to enable the git hooks`,
    );
  } else if (
    result.decisions.some(
      (d) => d.output.kind === "json" && /(^|\/)package\.json$/.test(d.output.path) && WROTE.includes(d.action),
    )
  ) {
    // A range written into package.json is not in the lockfile yet, and a frozen install (`npm ci`) refuses a
    // lockfile that disagrees with it. A new standard moves such a range without touching lefthook.yml.
    steps.push("package.json changed; install dependencies and commit the lockfile with it");
  }
  // said once, when the workflow is new: whether the repository is public is not something repokeeper can see
  if (result.decisions.some((d) => d.output.path === ".github/workflows/security.yml" && d.action === "create")) {
    steps.push(
      "code scanning is free on a public repository; on a private one, turn on GitHub Code Security, or the security workflow fails when it uploads its results",
    );
  }
  const { owner, name } = ctx.repo;
  if (owner && result.decisions.some((d) => d.output.path === SCORECARD_WORKFLOW && d.action === "create")) {
    // repokeeper does not manage the README; the badge shows once results have been published
    const project = `github.com/${owner}/${name}`;
    steps.push(
      `add the OpenSSF Scorecard badge to README.md once the first run on the default branch has published results: [![OpenSSF Scorecard](https://api.scorecard.dev/projects/${project}/badge)](https://scorecard.dev/viewer/?uri=${project})`,
    );
  }
  if (result.decisions.some((d) => d.output.path === AUTOMERGE_WORKFLOW && d.action === "create")) {
    steps.push(
      "run `repokeeper github apply` to allow auto-merge; Dependabot's updates then merge once the checks and reviews the default branch requires have passed, and not at all while it requires none",
    );
  }
  if (ctx.platform.id === "github" && depsSettings(ctx.config)?.tool === "renovate") {
    // on GitHub, Renovate runs as the Mend app; repokeeper writes its settings, not the app
    if (result.decisions.some((d) => d.output.path === "renovate.json" && ["create", "adopt"].includes(d.action))) {
      steps.push(
        "install the Mend Renovate GitHub App (https://github.com/apps/renovate) on this repository; it reads renovate.json and opens the dependency updates",
      );
    }
  }
  const publish = result.decisions.find(
    (d) => d.output.module === "publish" && d.output.kind === "yaml" && d.action === "create",
  );
  if (publish && ctx.platform.id === "github") {
    const plan = publishPlan(ctx);
    if (!("problem" in plan)) steps.push(trustedPublisherStep(ctx, plan.registry));
  }
  const formatter = formatterStep(ctx, result);
  if (formatter) steps.push(formatter);
  if (wrote(".gitattributes")) {
    const crlf = await crlfTrackedFiles(root);
    if (crlf.length > 0) {
      const files = crlf.length === 1 ? "1 file is" : `${crlf.length} files are`;
      steps.push(
        `${files} stored with CRLF line endings; run \`git add --renormalize .\` so they follow .gitattributes`,
      );
    }
  }
  return steps;
}

/** Problems repokeeper can't fix itself; printed, but not counted as drift. */
export async function printWarnings(root: string, ctx: ModuleContext, io: Io): Promise<void> {
  if (ctx.config.modules.ci && ctx.platform.id === "github") {
    for (const { file, command } of await duplicateTestRuns(root, ctx.stacks)) {
      io.out(
        `note: ${file} also runs "${command}", which the repokeeper ci job now runs too; drop one of them to save CI time`,
      );
    }
  }
  if (ctx.platform.id === "gitlab" && ctx.config.modules.autoupdate) {
    io.out(
      "note: modules.autoupdate writes nothing on gitlab; run `repokeeper update` by hand when a new standard is out",
    );
  }
  if (ctx.platform.id === "gitlab" && ctx.config.modules.security) {
    io.out(
      "note: modules.security writes nothing on gitlab; include GitLab's SAST and Secret-Detection templates in .gitlab-ci.yml instead",
    );
  }
  if (ctx.platform.id === "gitlab" && ctx.config.modules.cache_cleanup) {
    io.out(
      "note: modules.cache_cleanup writes nothing on gitlab; there are no Actions caches there, and runner caches expire on the runner",
    );
  }
  if (ctx.platform.id === "gitlab" && ctx.config.modules.workflow_lint) {
    io.out(
      "note: modules.workflow_lint writes nothing on gitlab; actionlint and zizmor read GitHub Actions workflows, and GitLab checks .gitlab-ci.yml itself",
    );
  }
  if (ctx.config.modules.scorecard) {
    const slug = `${ctx.repo.owner}/${ctx.repo.name}`;
    if (ctx.platform.id === "gitlab") {
      io.out(
        "note: modules.scorecard writes nothing on gitlab; the OpenSSF Scorecard action runs on GitHub Actions and publishes results of public GitHub repositories",
      );
    } else if (ctx.repo.visibility === null) {
      io.out(
        `note: modules.scorecard: could not ask GitHub whether ${slug} is public; the workflow is written, and its job skips itself on a private repository`,
      );
    } else if (ctx.repo.visibility && ctx.repo.visibility !== "public") {
      io.out(
        `note: modules.scorecard writes nothing: GitHub does not show ${slug} to everyone (it is private, internal or not on GitHub yet), and Scorecard publishes results of public repositories only`,
      );
    }
  }
  if (ctx.platform.id === "gitlab" && ctx.config.modules.automerge) {
    io.out("note: modules.automerge writes nothing on gitlab; Renovate's own automerge setting does that work there");
  }
  if (ctx.config.modules.publish) {
    const plan = publishPlan(ctx);
    if (ctx.platform.id === "gitlab") {
      io.out(
        "note: modules.publish writes nothing on gitlab; publishing is written for GitHub's release workflow only",
      );
    } else if ("problem" in plan) {
      io.out(`note: modules.publish writes nothing: ${plan.problem}`);
    }
  }
  if (ctx.platform.id === "gitlab") {
    for (const stack of ctx.stacks) {
      const os = stack.ci?.with.os;
      if (os !== undefined && os !== '["ubuntu-latest"]') {
        io.out(`note: ${stack.id}.os is ignored on gitlab (Linux runners only)`);
      }
      if (stack.id === "docker" && stack.ci?.with.build === "true") {
        io.out("note: docker.build is ignored on gitlab: building an image there needs a runner set up for it");
      }
    }
    // repokeeper's jobs use GitLab's default stages; a stages list of the user's own replaces those
    let ci: { stages?: unknown } | null = null;
    try {
      ci = parse(await readFile(join(root, ".gitlab-ci.yml"), "utf8"));
    } catch {}
    if (Array.isArray(ci?.stages)) {
      const stages = ci.stages as unknown[];
      const missing = ["test", "deploy"].filter((stage) => !stages.includes(stage));
      if (missing.length > 0) {
        io.out(
          `warning: .gitlab-ci.yml: stages lacks ${missing.join(" and ")}, which repokeeper's jobs use; add it, or GitLab rejects the pipeline`,
        );
      }
    }
  }
  if (!ctx.config.modules.editorconfig) return;
  const text = await readFile(join(root, ".gitattributes"), "utf8").catch(() => "");
  for (const { line, by } of overriddenAttributes(text, "editorconfig")) {
    io.out(
      `warning: .gitattributes: "${line}" has no effect because repokeeper's "${by}" comes later; move it below the repokeeper block to keep it`,
    );
  }
}

export function hasDrift(result: SyncResult): boolean {
  return result.decisions.some((d) => d.action !== "unchanged") || result.removals.some((r) => r.action !== "release");
}
