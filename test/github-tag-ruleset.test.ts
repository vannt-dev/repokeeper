import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { run } from "../src/cli.js";
import { parseConfig } from "../src/config/load.js";
import type { ApiResponse, GitHubApi } from "../src/github/api.js";
import { planGithub, TAG_RULESET_NAME } from "../src/github/settings.js";
import { capture, tempDir } from "./helpers.js";

interface FakeRuleset {
  id: number;
  name: string;
  target: string;
  enforcement: string;
  include: string[];
  exclude?: string[];
  rules: unknown[];
  bypass?: unknown[];
}

/** A fake GitHub holding the repository's rulesets, recording every write. */
function fakeApi(rulesets: FakeRuleset[] = []) {
  const writes: { method: string; path: string; body?: unknown }[] = [];
  const reads: string[] = [];
  const api: GitHubApi = {
    async request(method, path, body): Promise<ApiResponse> {
      if (method !== "GET") {
        writes.push({ method, path, body });
        return { status: 200, data: {} };
      }
      reads.push(path);
      const rest = path.replace("/repos/o/r", "");
      if (rest === "") return { status: 200, data: {} };
      if (rest.startsWith("/rulesets?")) {
        return { status: 200, data: rulesets.map(({ id, name, target }) => ({ id, name, target })) };
      }
      const ruleset = rulesets.find((r) => rest === `/rulesets/${r.id}`);
      if (ruleset) {
        return {
          status: 200,
          data: {
            target: ruleset.target,
            enforcement: ruleset.enforcement,
            conditions: { ref_name: { include: ruleset.include, exclude: ruleset.exclude ?? [] } },
            rules: ruleset.rules,
            ...(ruleset.bypass ? { bypass_actors: ruleset.bypass } : {}),
          },
        };
      }
      return { status: 404, data: { message: "Not Found" } };
    },
  };
  return { api, writes, reads };
}

const apply = async (api: GitHubApi, changes: Awaited<ReturnType<typeof planGithub>>) => {
  for (const change of changes) await change.apply(api);
};
const rows = (changes: Awaited<ReturnType<typeof planGithub>>) => changes.map((c) => [c.setting, c.from, c.to]);

const tagRuleset = (overrides: Partial<FakeRuleset> = {}): FakeRuleset => ({
  id: 7,
  name: TAG_RULESET_NAME,
  target: "tag",
  enforcement: "active",
  include: ["refs/tags/v*.*.*"],
  rules: [{ type: "deletion" }, { type: "non_fast_forward" }],
  ...overrides,
});

describe("github apply: the release tag ruleset", () => {
  it("creates a tag ruleset that blocks deleting and moving release tags, never creating them", async () => {
    const { api, writes } = fakeApi();
    const changes = await planGithub(api, "o", "r", { protect_tags: true });
    expect(rows(changes)).toEqual([["protect_tags", "(none)", "no deletion, no force update; on v*.*.*"]]);
    await apply(api, changes);
    expect(writes).toEqual([
      {
        method: "POST",
        path: "/repos/o/r/rulesets",
        body: {
          name: TAG_RULESET_NAME,
          target: "tag",
          enforcement: "active",
          conditions: { ref_name: { include: ["refs/tags/v*.*.*"], exclude: [] } },
          rules: [{ type: "deletion" }, { type: "non_fast_forward" }],
        },
      },
    ]);
  });

  it("takes the tag patterns from the configuration", async () => {
    const { api, writes } = fakeApi();
    const changes = await planGithub(api, "o", "r", { protect_tags: { tags: ["v*", "refs/tags/*-v*"] } });
    expect(rows(changes)).toEqual([["protect_tags", "(none)", "no deletion, no force update; on v*, *-v*"]]);
    await apply(api, changes);
    expect(writes[0]?.body).toMatchObject({
      conditions: { ref_name: { include: ["refs/tags/v*", "refs/tags/*-v*"], exclude: [] } },
    });
  });

  it("changes nothing when the ruleset is as asked", async () => {
    expect(await planGithub(fakeApi([tagRuleset()]).api, "o", "r", { protect_tags: true })).toEqual([]);
  });

  it("brings a drifted ruleset back, keeping its bypass list, exclusions and other rules", async () => {
    const bypass = [{ actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" }];
    const { api, writes } = fakeApi([
      tagRuleset({
        enforcement: "evaluate",
        exclude: ["refs/tags/v0.*"],
        rules: [{ type: "deletion" }, { type: "update" }],
        bypass,
      }),
    ]);
    const changes = await planGithub(api, "o", "r", { protect_tags: true });
    expect(rows(changes)).toEqual([
      ["protect_tags", "no deletion, force update allowed; on v*.*.*", "no deletion, no force update; on v*.*.*"],
    ]);
    await apply(api, changes);
    expect(writes).toEqual([
      {
        method: "PUT",
        path: "/repos/o/r/rulesets/7",
        body: {
          name: TAG_RULESET_NAME,
          target: "tag",
          enforcement: "active",
          conditions: { ref_name: { include: ["refs/tags/v*.*.*"], exclude: ["refs/tags/v0.*"] } },
          rules: [{ type: "deletion" }, { type: "non_fast_forward" }, { type: "update" }],
          bypass_actors: bypass,
        },
      },
    ]);
  });

  it("removes it with false, and leaves a branch ruleset of the same name alone", async () => {
    const branch = { ...tagRuleset(), id: 3, target: "branch" };
    const { api, writes } = fakeApi([branch, tagRuleset()]);
    const changes = await planGithub(api, "o", "r", { protect_tags: false });
    expect(rows(changes)).toEqual([["protect_tags", "no deletion, no force update; on v*.*.*", "(none)"]]);
    await apply(api, changes);
    expect(writes).toEqual([{ method: "DELETE", path: "/repos/o/r/rulesets/7", body: undefined }]);
    expect(await planGithub(fakeApi([branch]).api, "o", "r", { protect_tags: false })).toEqual([]);
  });

  it("does not read the rulesets when the key is left out, and reads them once with protect", async () => {
    const left = fakeApi([tagRuleset()]);
    expect(await planGithub(left.api, "o", "r", {})).toEqual([]);
    expect(left.reads).toEqual(["/repos/o/r"]);
    const both = fakeApi([tagRuleset()]);
    await planGithub(both.api, "o", "r", { protect: { require_pull_request: false }, protect_tags: true });
    expect(both.reads.filter((path) => path.startsWith("/repos/o/r/rulesets?"))).toHaveLength(1);
  });
});

describe(".repokeeper.yml: protect_tags", () => {
  const config = (lines: string[]) =>
    parseConfig(
      [
        "schema: 1",
        "standard: 1.0.0",
        "platform: github",
        "stacks: [node]",
        "modules: { health: false }",
        ...lines,
        "",
      ].join("\n"),
    );

  it("accepts true, false and a list of tag patterns, and nothing else", () => {
    expect(config(["github:", "  protect_tags: true"]).github?.protect_tags).toBe(true);
    expect(config(["github:", "  protect_tags: false"]).github?.protect_tags).toBe(false);
    expect(config(["github:", "  protect_tags: { tags: ['v*'] }"]).github?.protect_tags).toEqual({ tags: ["v*"] });
    expect(() => config(["github:", "  protect_tags: { tags: [] }"])).toThrow(/protect_tags/);
    expect(() => config(["github:", "  protect_tags: { creation: true }"])).toThrow(/creation is not a known key/);
  });
});

describe("repokeeper github apply --dry-run: protect_tags", () => {
  it("prints the ruleset the way it prints every other setting, and writes nothing", async () => {
    const dir = await tempDir();
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/o/r.git"], { cwd: dir });
    await writeFile(
      join(dir, ".repokeeper.yml"),
      [
        "schema: 1",
        "standard: 1.2.2",
        "platform: github",
        "stacks: [node]",
        "modules:",
        "  health: false",
        "github:",
        "  protect_tags: true",
        "",
      ].join("\n"),
    );
    const { api, writes } = fakeApi();
    const c = capture(dir);
    const code = await run(["github", "apply", "--dry-run"], { ...c.io, githubApi: api });
    expect(code).toBe(0);
    expect(c.out).toEqual([
      "change     protect_tags: (none) -> no deletion, no force update; on v*.*.*",
      "dry run: nothing applied",
    ]);
    expect(writes).toEqual([]);
  });
});
