import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { run } from "../src/cli.js";
import { applyPreset } from "../src/commands/presets.js";
import { defaultConfig } from "../src/config/types.js";
import { reportsCheck, workflowChecks } from "../src/github/checks.js";
import { capture, publicRepoApi, tempDir } from "./helpers.js";

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });

const base = (platform: "github" | "gitlab" = "github") =>
  defaultConfig({
    stacks: ["node"],
    standard: "1.0.0",
    copyright: "2026 Demo",
    contact: "https://example.com",
    codeowners: ["@demo"],
    platform,
  });

async function nodeRepo(): Promise<string> {
  const dir = await tempDir();
  await writeFile(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "demo", scripts: { test: "vitest run" }, devDependencies: { prettier: "^3.0.0" } }, null, 2)}\n`,
  );
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.name", "Demo User");
  sh(dir, "config", "user.email", "demo@example.com");
  sh(dir, "config", "core.autocrlf", "false");
  sh(dir, "remote", "add", "origin", "https://github.com/demo-owner/demo.git");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "chore: initial");
  return dir;
}

/** Runs the CLI as in a terminal: `answers` are given to the yes/no questions in order; Enter is `undefined`. */
async function repokeeper(dir: string, args: string[], answers?: Array<boolean | undefined>) {
  const c = capture(dir);
  const asked: string[] = [];
  // the Scorecard workflow is listed for a public repository; no test asks the real GitHub
  const base = { ...c.io, githubApi: publicRepoApi() };
  const io = answers
    ? {
        ...base,
        confirm: async (question: string, fallback = false) => {
          asked.push(question);
          const answer = answers[asked.length - 1];
          return answer === undefined ? fallback : answer;
        },
      }
    : base;
  const code = await run(args, io);
  return { code, out: c.out.join("\n"), err: c.err.join("\n"), asked };
}

describe("presets", () => {
  it("standard is the configuration init has always written", () => {
    expect(applyPreset(base(), "standard")).toEqual(base());
  });

  it("essential keeps editor settings, .gitignore and CI", () => {
    expect(applyPreset(base(), "essential").modules).toEqual({
      editorconfig: true,
      gitignore: true,
      ci: true,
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
    });
    expect(applyPreset(base(), "essential").github).toBeUndefined();
  });

  it("strict adds the drift check and protection, with a required review on GitHub", () => {
    const strict = applyPreset({ ...base(), github: { default_branch: "trunk" } }, "strict");
    expect(strict.modules).toEqual({ ...base().modules, drift: true });
    expect(strict.github).toEqual({
      default_branch: "trunk",
      security: { dependabot_alerts: true, dependabot_security_updates: true },
      protect: {
        require_pull_request: true,
        required_approvals: 1,
        allow_force_push: false,
        required_checks: ["CI result"],
      },
    });
  });

  it("strict on GitLab protects the default branch and makes the pipeline decide a merge", () => {
    const gitlab = applyPreset({ ...base("gitlab"), gitlab: { default_branch: "trunk" } }, "strict");
    expect(gitlab.modules.drift).toBe(true);
    expect(gitlab.github).toBeUndefined();
    // the release job pushes its commit with a Maintainer token, so push stays open to that role
    expect(gitlab.gitlab).toEqual({
      default_branch: "trunk",
      merge: { pipeline_must_succeed: true },
      protect: { push: "maintainers", merge: "maintainers", allow_force_push: false },
    });
    // without CI a merge request has no pipeline, and GitLab would then refuse every merge
    const noCi = base("gitlab");
    noCi.modules.ci = false;
    expect(applyPreset(noCi, "strict").gitlab).toEqual({
      protect: { push: "maintainers", merge: "maintainers", allow_force_push: false },
    });
  });
});

describe("init --preset", () => {
  it("essential writes only the basics, and the repository then checks clean", async () => {
    const dir = await nodeRepo();
    const init = await repokeeper(dir, ["init", "--preset", "essential"]);
    expect(init.err).toBe("");
    expect(init.code).toBe(0);

    for (const file of [".editorconfig", ".gitignore", ".github/workflows/ci.yml"]) {
      expect(existsSync(join(dir, file)), file).toBe(true);
    }
    for (const file of [
      "lefthook.yml",
      "commitlint.config.mjs",
      "release-please-config.json",
      ".github/dependabot.yml",
      "CONTRIBUTING.md",
      "LICENSE",
    ]) {
      expect(existsSync(join(dir, file)), file).toBe(false);
    }
    const ci = parse(await readFile(join(dir, ".github/workflows/ci.yml"), "utf8"));
    expect(Object.keys(ci.jobs)).toEqual(["node", "result"]);
    // nothing of repokeeper's tools in package.json when hooks and commit linting are off
    expect(JSON.parse(await readFile(join(dir, "package.json"), "utf8")).devDependencies).toEqual({
      prettier: "^3.0.0",
    });
    expect(parse(await readFile(join(dir, ".repokeeper.yml"), "utf8")).modules.health).toBe(false);

    sh(dir, "add", "-A");
    sh(dir, "commit", "-qm", "chore: apply standard");
    expect((await repokeeper(dir, ["check"])).code).toBe(0);
  });

  it("strict writes the settings into the config and says how to apply them", async () => {
    const dir = await nodeRepo();
    const init = await repokeeper(dir, ["init", "--preset", "strict"]);
    expect(init.code).toBe(0);
    expect(init.out).toContain(
      "next: run `repokeeper github apply` to put the branch protection and security settings in place",
    );
    const config = parse(await readFile(join(dir, ".repokeeper.yml"), "utf8"));
    expect(config.modules.drift).toBe(true);
    expect(config.github.protect.required_approvals).toBe(1);
    const ciText = await readFile(join(dir, ".github/workflows/ci.yml"), "utf8");
    const ci = parse(ciText);
    expect(Object.keys(ci.jobs).sort()).toEqual(["commits", "node", "repokeeper", "result"]);
    expect(ci.jobs.result.name).toBe("CI result");
    expect(ci.jobs.result.needs).toEqual(["node", "commits", "repokeeper"]);
    // `github apply` drops a required check no job reports; this one must survive
    expect(reportsCheck(workflowChecks([ciText]), "CI result")).toBe(true);
    expect(config.github.protect.required_checks).toEqual(["CI result"]);
  });

  it("strict on GitLab writes the protection and names gitlab apply", async () => {
    const dir = await nodeRepo();
    const init = await repokeeper(dir, ["init", "--preset", "strict", "--platform", "gitlab"]);
    expect(init.code).toBe(0);
    expect(init.out).toContain(
      "next: run `repokeeper gitlab apply` to put the branch protection and merge settings in place",
    );
    expect(init.out).not.toContain("github apply");
    const config = parse(await readFile(join(dir, ".repokeeper.yml"), "utf8"));
    expect(config.gitlab).toEqual({
      merge: { pipeline_must_succeed: true },
      protect: { push: "maintainers", merge: "maintainers", allow_force_push: false },
    });
    const standard = await repokeeper(await nodeRepo(), ["init", "--platform", "gitlab"]);
    expect(standard.code).toBe(0);
    expect(standard.out).not.toContain("gitlab apply");
  });

  it("the default run prints nothing new and asks nothing", async () => {
    const dir = await nodeRepo();
    const init = await repokeeper(dir, ["init"], []);
    expect(init.code).toBe(0);
    expect(init.asked).toEqual([]);
    expect(init.out).not.toContain("github apply");
  });

  it("refuses an unknown preset and the flags on another command", async () => {
    const dir = await nodeRepo();
    const unknown = await repokeeper(dir, ["init", "--preset", "enterprise"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("unknown preset enterprise; expected one of essential, standard, strict");
    const misplaced = await repokeeper(dir, ["check", "--preset", "strict"]);
    expect(misplaced.code).toBe(2);
    expect(misplaced.err).toContain("--preset and --interactive are only for init");
  });
});

describe("init --interactive", () => {
  // the modules are asked about in this order, then the write is confirmed
  const QUESTIONS = [
    "Apply editorconfig?",
    "Apply gitignore?",
    "Apply commits?",
    "Apply hooks?",
    "Apply ci?",
    "Apply release?",
    "Apply deps?",
    "Apply health?",
    "Apply drift?",
    "Apply autoupdate?",
    "Apply security?",
    "Apply cache_cleanup?",
    "Apply automerge?",
    "Apply publish?",
    "Apply workflow_lint?",
    "Apply scorecard?",
    "Write these files?",
  ];

  it("names the files of each part, takes the answers, and writes only what was chosen", async () => {
    const dir = await nodeRepo();
    // editor, ignore, commits, hooks, ci, release, deps, health, drift, update, security, caches, automerge, publish,
    // workflow lint, scorecard, write
    const init = await repokeeper(
      dir,
      ["init", "--interactive"],
      [
        undefined,
        undefined,
        true,
        false,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      ],
    );
    expect(init.err).toBe("");
    expect(init.code).toBe(0);
    expect(init.asked).toEqual(QUESTIONS);
    // each question was preceded by what that part would write
    expect(init.out).toContain("hooks:\n  lefthook.yml");
    expect(init.out).toContain("release:\n  .github/workflows/release.yml");
    expect(init.out).toContain("a job that fails a pull request when a managed file was edited by hand");
    expect(init.out).toContain("autoupdate:\n  .github/workflows/repokeeper-autoupdate.yml");
    expect(init.out).toContain("security:\n  .github/workflows/security.yml");
    expect(init.out).toContain("cache_cleanup:\n  .github/workflows/cache-cleanup.yml");
    expect(init.out).toContain("automerge:\n  .github/workflows/automerge.yml");
    expect(init.out).toContain("publish:\n  .github/workflows/release.yml");
    expect(init.out).toContain("workflow_lint:\n  .github/workflows/workflow-lint.yml\n  .github/zizmor.yml");
    expect(init.out).toContain("scorecard:\n  .github/workflows/scorecard.yml");

    const config = parse(await readFile(join(dir, ".repokeeper.yml"), "utf8"));
    expect(config.modules).toMatchObject({ commits: true, hooks: false, ci: true, release: false, deps: true });
    // Enter on drift keeps the standard preset's answer, which is no
    expect(config.modules.drift).toBe(false);
    // the same for the update pull requests, and a switch that is off is not written at all
    expect(config.modules).not.toHaveProperty("autoupdate");
    expect(existsSync(join(dir, ".github/workflows/repokeeper-autoupdate.yml"))).toBe(false);
    // and for code scanning
    expect(config.modules).not.toHaveProperty("security");
    expect(existsSync(join(dir, ".github/workflows/security.yml"))).toBe(false);
    // and for the cache cleanup
    expect(config.modules).not.toHaveProperty("cache_cleanup");
    expect(existsSync(join(dir, ".github/workflows/cache-cleanup.yml"))).toBe(false);
    // and for Dependabot auto-merge
    expect(config.modules).not.toHaveProperty("automerge");
    expect(existsSync(join(dir, ".github/workflows/automerge.yml"))).toBe(false);
    // and for publishing
    expect(config.modules).not.toHaveProperty("publish");
    expect(existsSync(join(dir, ".github/workflows/release.yml"))).toBe(false);
    // and for the workflow lint
    expect(config.modules).not.toHaveProperty("workflow_lint");
    expect(existsSync(join(dir, ".github/workflows/workflow-lint.yml"))).toBe(false);
    expect(existsSync(join(dir, ".github/zizmor.yml"))).toBe(false);
    // and for the Scorecard
    expect(config.modules).not.toHaveProperty("scorecard");
    expect(existsSync(join(dir, ".github/workflows/scorecard.yml"))).toBe(false);
    expect(existsSync(join(dir, "lefthook.yml"))).toBe(false);
    expect(existsSync(join(dir, "release-please-config.json"))).toBe(false);
    expect(existsSync(join(dir, "commitlint.config.mjs"))).toBe(true);
    expect(existsSync(join(dir, ".github/dependabot.yml"))).toBe(true);
  });

  it("starts from the preset: Enter all the way through essential keeps it essential", async () => {
    const dir = await nodeRepo();
    const init = await repokeeper(
      dir,
      ["init", "-i", "--preset", "essential"],
      new Array(QUESTIONS.length).fill(undefined),
    );
    expect(init.code).toBe(0);
    expect(init.asked).toEqual(QUESTIONS);
    expect(existsSync(join(dir, "lefthook.yml"))).toBe(false);
    expect(existsSync(join(dir, ".github/workflows/ci.yml"))).toBe(true);
    // a part the preset left out can still be taken, with its usual settings
    const other = await nodeRepo();
    const answers = new Array(QUESTIONS.length).fill(undefined);
    answers[7] = true;
    // and the update pull requests can be asked for here
    answers[9] = true;
    // and code scanning
    answers[10] = true;
    // and the cache cleanup
    answers[11] = true;
    // and Dependabot auto-merge
    answers[12] = true;
    // and publishing, which publishes what the release module releases, off in essential
    answers[13] = true;
    // and the workflow lint
    answers[14] = true;
    // and the Scorecard, for a repository GitHub shows to everyone
    answers[15] = true;
    const taken = await repokeeper(other, ["init", "-i", "--preset", "essential"], answers);
    expect(taken.out).toContain(
      "note: modules.publish writes nothing: it publishes what modules.release releases, which is off",
    );
    expect(parse(await readFile(join(other, ".repokeeper.yml"), "utf8")).modules.autoupdate).toBe(true);
    expect(existsSync(join(other, ".github/workflows/repokeeper-autoupdate.yml"))).toBe(true);
    expect(parse(await readFile(join(other, ".repokeeper.yml"), "utf8")).modules.security).toBe(true);
    expect(existsSync(join(other, ".github/workflows/security.yml"))).toBe(true);
    expect(parse(await readFile(join(other, ".repokeeper.yml"), "utf8")).modules.cache_cleanup).toBe(true);
    expect(existsSync(join(other, ".github/workflows/cache-cleanup.yml"))).toBe(true);
    expect(parse(await readFile(join(other, ".repokeeper.yml"), "utf8")).modules.automerge).toBe(true);
    expect(existsSync(join(other, ".github/workflows/automerge.yml"))).toBe(true);
    expect(parse(await readFile(join(other, ".repokeeper.yml"), "utf8")).modules.publish).toBe(true);
    expect(existsSync(join(other, ".github/workflows/release.yml"))).toBe(false);
    expect(parse(await readFile(join(other, ".repokeeper.yml"), "utf8")).modules.workflow_lint).toBe(true);
    expect(existsSync(join(other, ".github/workflows/workflow-lint.yml"))).toBe(true);
    expect(existsSync(join(other, ".github/zizmor.yml"))).toBe(true);
    expect(parse(await readFile(join(other, ".repokeeper.yml"), "utf8")).modules.scorecard).toBe(true);
    expect(existsSync(join(other, ".github/workflows/scorecard.yml"))).toBe(true);
    expect(parse(await readFile(join(other, ".repokeeper.yml"), "utf8")).modules.health.license).toBe("MIT");
    expect(existsSync(join(other, "CONTRIBUTING.md"))).toBe(true);
  });

  it("writes nothing when the last question is answered no", async () => {
    const dir = await nodeRepo();
    const answers = new Array(QUESTIONS.length).fill(undefined);
    answers[QUESTIONS.length - 1] = false;
    const init = await repokeeper(dir, ["init", "--interactive"], answers);
    expect(init.code).toBe(0);
    expect(init.out).toContain("nothing written");
    expect(existsSync(join(dir, ".repokeeper.yml"))).toBe(false);
    expect(existsSync(join(dir, "lefthook.yml"))).toBe(false);
  });

  it("with --dry-run asks about the parts and shows the result without the last question", async () => {
    const dir = await nodeRepo();
    const init = await repokeeper(
      dir,
      ["init", "--interactive", "--dry-run"],
      new Array(QUESTIONS.length - 1).fill(undefined),
    );
    expect(init.code).toBe(0);
    expect(init.asked).toEqual(QUESTIONS.slice(0, -1));
    expect(init.out).toContain("dry run: nothing written");
    expect(existsSync(join(dir, ".repokeeper.yml"))).toBe(false);
  });

  it("needs a terminal", async () => {
    const dir = await nodeRepo();
    const init = await repokeeper(dir, ["init", "--interactive"]);
    expect(init.code).toBe(2);
    expect(init.err).toContain("--interactive needs a terminal to ask its questions in");
    expect(existsSync(join(dir, ".repokeeper.yml"))).toBe(false);
  });
});
