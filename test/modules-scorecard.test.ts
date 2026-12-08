import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { run } from "../src/cli.js";
import { buildContext } from "../src/commands/context.js";
import { nextSteps, printWarnings } from "../src/commands/report.js";
import { parseConfig, renderConfig } from "../src/config/load.js";
import type { ApiResponse, GitHubApi } from "../src/github/api.js";
import { repoVisibility } from "../src/github/visibility.js";
import type { Output } from "../src/model.js";
import { MODULES } from "../src/modules/index.js";
import { scorecardModule } from "../src/modules/scorecard.js";
import { planOutputs } from "../src/plan.js";
import type { SyncResult } from "../src/sync/sync.js";
import { ACTION_PINS } from "../src/version.js";
import { capture, gitlabContext, makeContext, publicRepoApi, tempDir } from "./helpers.js";

const PATH = ".github/workflows/scorecard.yml";
const keys = (outputs: Output[]) =>
  Object.fromEntries(outputs.flatMap((o) => (o.kind === "yaml" ? [[o.keyPath.join("."), o.value]] : [])));
const on = (overrides: Parameters<typeof makeContext>[0] = {}) =>
  makeContext({ ...overrides, modules: { scorecard: true, ...overrides.modules } });
const publicRepo = { owner: "vannt-dev", name: "example", visibility: "public" as const };

interface Step {
  name: string;
  uses: string;
  with: Record<string, unknown>;
  run?: string;
}
interface Job {
  if: string;
  "runs-on": string;
  permissions: Record<string, string>;
  steps: Step[];
  env?: unknown;
  defaults?: unknown;
}

/** A fake GitHub that answers the repository read with `status` and `data`, counting the reads. */
function repoApi(status: number, data: unknown = null): GitHubApi & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    async request(method, path): Promise<ApiResponse> {
      reads.push(`${method} ${path}`);
      return { status, data };
    },
  };
}

describe("scorecard module", () => {
  it("is off unless asked for, and round-trips through the configuration file", () => {
    expect(makeContext().config.modules.scorecard).toBe(false);
    expect(scorecardModule.enabled(makeContext().config)).toBe(false);
    expect(planOutputs(makeContext()).some((output) => output.path === PATH)).toBe(false);
    // a file without the line is one every earlier repokeeper reads as well
    expect(renderConfig(makeContext().config)).not.toContain("scorecard");

    expect(scorecardModule.enabled(on().config)).toBe(true);
    expect(parseConfig(renderConfig(on().config)).modules.scorecard).toBe(true);
    expect(MODULES).toContain(scorecardModule);
  });

  it("runs Scorecard on the default branch, weekly and by hand, and publishes the results", () => {
    const outputs = scorecardModule.outputs(on({ repo: publicRepo }));
    expect(new Set(outputs.map((output) => output.path))).toEqual(new Set([PATH]));
    expect(outputs.every((output) => output.module === "scorecard")).toBe(true);

    const out = keys(outputs);
    expect(out.name).toBe("scorecard");
    expect(out.on).toEqual({
      push: { branches: ["main"] },
      schedule: [{ cron: "29 6 * * 4" }],
      workflow_dispatch: null,
    });
    // nothing at the top: Scorecard's API refuses results of a workflow with write permissions there
    expect(out.permissions).toEqual({});
    expect(out.env).toBeUndefined();
    expect(out.defaults).toBeUndefined();

    const job = out["jobs.analysis"] as Job;
    expect(job["runs-on"]).toBe("ubuntu-latest");
    expect(job.permissions).toEqual({
      "security-events": "write",
      "id-token": "write",
      contents: "read",
      actions: "read",
    });
    // on the default branch only, and never on a repository that turned private after the file was written
    expect(job.if).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression
      "${{ github.ref_name == github.event.repository.default_branch && !github.event.repository.private }}",
    );
    expect(job.env).toBeUndefined();
    expect(job.defaults).toBeUndefined();
    expect(job.steps).toEqual([
      {
        name: "Check out",
        uses: `actions/checkout@${ACTION_PINS.checkout.sha}`,
        with: { "persist-credentials": false },
      },
      {
        name: "Run Scorecard",
        uses: `ossf/scorecard-action@${ACTION_PINS.scorecard.sha}`,
        with: { results_file: "results.sarif", results_format: "sarif", publish_results: true },
      },
      {
        name: "Upload to code scanning",
        uses: `github/codeql-action/upload-sarif@${ACTION_PINS.uploadSarif.sha}`,
        with: { sarif_file: "results.sarif" },
      },
    ]);
  });

  it("keeps to what Scorecard's API accepts from a publishing workflow", () => {
    const job = keys(scorecardModule.outputs(on({ repo: publicRepo })))["jobs.analysis"] as Job;
    const approved = [
      "actions/checkout",
      "actions/upload-artifact",
      "github/codeql-action/upload-sarif",
      "ossf/scorecard-action",
      "step-security/harden-runner",
    ];
    for (const step of job.steps) {
      expect(step.run).toBeUndefined();
      expect(approved).toContain(step.uses.split("@")[0]);
    }
  });

  it("follows the default branch the configuration names", () => {
    const develop = on({ repo: publicRepo, config: { github: { default_branch: "develop" } } });
    expect(keys(scorecardModule.outputs(develop)).on).toMatchObject({ push: { branches: ["develop"] } });
  });

  it("pins the actions to release commits, upload-sarif to the one codeql.yml uses", () => {
    expect(ACTION_PINS.scorecard).toEqual({
      action: "ossf/scorecard-action",
      sha: "23f22cd43608bae7a1f1fa2603d7314dee9538a5",
      version: "v2.6.0",
    });
    expect(ACTION_PINS.uploadSarif.action).toBe("github/codeql-action/upload-sarif");
    const codeql = readFileSync(".github/workflows/codeql.yml", "utf8");
    expect(codeql).toContain(
      `github/codeql-action/analyze@${ACTION_PINS.uploadSarif.sha} # ${ACTION_PINS.uploadSarif.version}`,
    );
  });

  it("writes nothing for a repository GitHub does not show to everyone", () => {
    for (const visibility of ["private", "internal"] as const) {
      expect(scorecardModule.outputs(on({ repo: { ...publicRepo, visibility } }))).toEqual([]);
    }
    // one GitHub could not be asked about is written: the job skips itself if it turns out private
    expect(scorecardModule.outputs(on({ repo: { ...publicRepo, visibility: null } }))).not.toEqual([]);
    expect(scorecardModule.outputs(on())).not.toEqual([]);
  });

  it("says why it wrote nothing for a private repository, and nothing for a public one", async () => {
    const noted = capture();
    await printWarnings(await tempDir(), on({ repo: { ...publicRepo, visibility: "private" } }), noted.io);
    expect(noted.out).toContain(
      "note: modules.scorecard writes nothing: GitHub does not show vannt-dev/example to everyone (it is private, internal or not on GitHub yet), and Scorecard publishes results of public repositories only",
    );
    const unknown = capture();
    await printWarnings(await tempDir(), on({ repo: { ...publicRepo, visibility: null } }), unknown.io);
    expect(unknown.out).toContain(
      "note: modules.scorecard: could not ask GitHub whether vannt-dev/example is public; the workflow is written, and its job skips itself on a private repository",
    );
    const quiet = capture();
    await printWarnings(await tempDir(), on({ repo: publicRepo }), quiet.io);
    expect(quiet.out.join("\n")).not.toContain("scorecard");
  });

  it("writes nothing on GitLab, and says so", async () => {
    expect(scorecardModule.outputs(gitlabContext({ modules: { scorecard: true } }))).toEqual([]);
    const noted = capture();
    await printWarnings(await tempDir(), gitlabContext({ modules: { scorecard: true } }), noted.io);
    expect(noted.out).toContain(
      "note: modules.scorecard writes nothing on gitlab; the OpenSSF Scorecard action runs on GitHub Actions and publishes results of public GitHub repositories",
    );
  });

  it("names the badge to add, once: when the workflow is new", async () => {
    const workflow: Output = { kind: "yaml", module: "scorecard", path: PATH, keyPath: ["name"], value: "scorecard" };
    const result = (action: string): SyncResult =>
      ({ decisions: [{ output: workflow, action }], removals: [] }) as unknown as SyncResult;
    expect(await nextSteps(".", on({ repo: publicRepo }), result("create"))).toEqual([
      "add the OpenSSF Scorecard badge to README.md once the first run on the default branch has published results: [![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/vannt-dev/example/badge)](https://scorecard.dev/viewer/?uri=github.com/vannt-dev/example)",
    ]);
    expect(await nextSteps(".", on({ repo: publicRepo }), result("unchanged"))).toEqual([]);
  });
});

describe("whether the repository is public", () => {
  it("is read from GitHub, and a 404 is a repository GitHub does not show to everyone", async () => {
    expect(await repoVisibility(repoApi(200, { private: false, visibility: "public" }), "o", "n")).toBe("public");
    expect(await repoVisibility(repoApi(200, { private: true, visibility: "private" }), "o", "n")).toBe("private");
    expect(await repoVisibility(repoApi(200, { private: true, visibility: "internal" }), "o", "n")).toBe("internal");
    expect(await repoVisibility(repoApi(200, { private: true }), "o", "n")).toBe("private");
    expect(await repoVisibility(repoApi(404), "o", "n")).toBe("private");
    // a rate limit or an outage is not an answer
    expect(await repoVisibility(repoApi(403), "o", "n")).toBeNull();
    expect(await repoVisibility(repoApi(500), "o", "n")).toBeNull();
    const offline: GitHubApi = {
      request: async () => {
        throw new Error("network down");
      },
    };
    expect(await repoVisibility(offline, "o", "n")).toBeNull();
  });

  it("is asked only when the module is on, on GitHub, for a repository with an owner", async () => {
    const root = await tempDir();
    await writeFile(join(root, "package.json"), `${JSON.stringify({ name: "demo" })}\n`);
    const config = makeContext({ modules: { scorecard: true } }).config;
    const repo = { owner: "vannt-dev", name: "example" };
    const api = repoApi(200, { private: false, visibility: "public" });
    expect((await buildContext(root, config, repo, api)).repo.visibility).toBe("public");
    expect(api.reads).toEqual(["GET /repos/vannt-dev/example"]);

    const idle = repoApi(200, { private: false, visibility: "public" });
    const off = makeContext().config;
    expect((await buildContext(root, off, repo, idle)).repo.visibility).toBeUndefined();
    expect((await buildContext(root, config, { owner: null, name: "example" }, idle)).repo.visibility).toBeUndefined();
    // a visibility already read is not read again
    await buildContext(root, config, { ...repo, visibility: "private" }, idle);
    expect(idle.reads).toEqual([]);
  });
});

describe("init with modules.scorecard", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });

  async function repoWithScorecard(): Promise<string> {
    const dir = await tempDir();
    await writeFile(join(dir, "package.json"), `${JSON.stringify({ name: "demo", version: "1.0.0" }, null, 2)}\n`);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.name", "Demo User");
    git(dir, "config", "user.email", "demo@example.com");
    git(dir, "config", "core.autocrlf", "false");
    git(dir, "remote", "add", "origin", "https://github.com/demo-owner/demo.git");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "chore: initial");
    const c = capture(dir);
    expect(await run(["init", "--stack", "node"], { ...c.io, githubApi: publicRepoApi() })).toBe(0);
    const config = parse(await readFile(join(dir, ".repokeeper.yml"), "utf8"));
    config.modules.scorecard = true;
    await writeFile(join(dir, ".repokeeper.yml"), stringify(config));
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "chore: repokeeper");
    return dir;
  }

  it("writes the workflow for a public repository", async () => {
    const dir = await repoWithScorecard();
    const c = capture(dir);
    expect(await run(["update"], { ...c.io, githubApi: publicRepoApi() })).toBe(0);
    expect(existsSync(join(dir, PATH))).toBe(true);
    expect(c.out.join("\n")).toContain("next: add the OpenSSF Scorecard badge to README.md");
    const check = capture(dir);
    expect(await run(["check"], { ...check.io, githubApi: publicRepoApi() })).toBe(0);
  });

  it("skips it for a private repository, with a note", async () => {
    const dir = await repoWithScorecard();
    const c = capture(dir);
    const api = repoApi(200, { private: true, visibility: "private" });
    expect(await run(["update"], { ...c.io, githubApi: api })).toBe(0);
    expect(existsSync(join(dir, PATH))).toBe(false);
    expect(c.out.join("\n")).toContain("note: modules.scorecard writes nothing: GitHub does not show demo-owner/demo");
    const check = capture(dir);
    expect(await run(["check"], { ...check.io, githubApi: api })).toBe(0);
  });

  it("removes the workflow it wrote once the repository is private", async () => {
    const dir = await repoWithScorecard();
    expect(await run(["update"], { ...capture(dir).io, githubApi: publicRepoApi() })).toBe(0);
    expect(existsSync(join(dir, PATH))).toBe(true);
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "chore: scorecard");
    const api = repoApi(200, { private: true, visibility: "private" });
    expect(await run(["update"], { ...capture(dir).io, githubApi: api })).toBe(0);
    expect(existsSync(join(dir, PATH))).toBe(false);
  });
});
