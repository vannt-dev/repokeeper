import { ApiError } from "../errors.js";
import type { ApiResponse, GitHubApi } from "./api.js";
import { GITHUB_ACTIONS_APP_ID, reportsCheck, workflowChecks } from "./checks.js";

/** The `github:` section of .repokeeper.yml. Only the keys present are managed. */
export interface GithubSettings {
  default_branch?: string;
  /**
   * Where the generated CI and release workflows find the reusable workflows they call. Not a
   * setting of the repository on GitHub: `github apply` leaves it alone.
   */
  workflows?: WorkflowSource;
  /** How the generated CI workflow runs. Not a setting of the repository either. */
  ci?: {
    /**
     * Globs, read as GitHub's path filters. A pull request that changes only matching paths
     * skips the stack jobs; the commit message and drift checks still run, so a required check
     * on them is still reported. GitHub only: GitLab's `rules:changes` cannot say "only".
     */
    skip_when_only?: string[];
  };
  description?: string;
  topics?: string[];
  merge?: {
    squash?: boolean;
    merge_commit?: boolean;
    rebase?: boolean;
    delete_branch_on_merge?: boolean;
    /** Lets a pull request merge by itself once what the branch requires has passed. */
    auto_merge?: boolean;
  };
  security?: {
    dependabot_alerts?: boolean;
    dependabot_security_updates?: boolean;
    /** GitHub's own scan of the repository for committed credentials. */
    secret_scanning?: boolean;
    /** Refuses a push that contains a credential; needs `secret_scanning`. */
    secret_scanning_push_protection?: boolean;
    /**
     * Locks the assets and tag of a release once it is published; only future releases. A workflow
     * that uploads assets to a published release breaks: create a draft, upload, then publish.
     */
    immutable_releases?: boolean;
    /**
     * Lets anyone report a vulnerability to the maintainers privately, from the Security tab.
     * GitHub offers it on public repositories; a private one is left as it is, with a warning.
     */
    private_vulnerability_reporting?: boolean;
  };
  /**
   * The repository's autolink references, the whole set: one not listed is removed, and an empty
   * list removes them all. Left out, the repository's autolinks stay as they are.
   */
  autolinks?: Autolink[];
  /** The `repokeeper` ruleset on the default branch, or on `branches`; false removes it. */
  protect?:
    | {
        require_pull_request?: boolean;
        required_approvals?: number;
        /**
         * Checks a pull request must pass, by the name it shows. A name is required from GitHub Actions;
         * `{ context, integration_id: null }` takes it from any app. Left out: `CI result` while
         * `modules.ci` is on (see `githubSettings`).
         */
        required_checks?: RequiredCheck[];
        /** Whether a pull request must be up to date with its base branch before it merges. */
        require_up_to_date?: boolean;
        /** The branches the ruleset covers, by name; left out, the default branch. */
        branches?: string[];
        allow_force_push?: boolean;
        /**
         * GitHub's "Automatically request Copilot code review" rule (`copilot_code_review`). `true`
         * or the object adds it, `false` removes it; left out, a rule already there stays as it is.
         * GitHub requests a review only when the pull request's author has Copilot code review.
         */
        copilot_review?: boolean | CopilotReview;
      }
    | false;
  /**
   * The `repokeeper-tags` ruleset: release tags cannot be deleted or moved by a force push; creating
   * one stays allowed. `true` covers `v*.*.*`, `tags` other patterns; false removes it.
   */
  protect_tags?: boolean | { tags?: string[] };
}

export interface CopilotReview {
  /** Review each new push to the pull request, not only the first; left out, false. */
  review_on_push?: boolean;
  /** Review draft pull requests too; left out, false. */
  review_draft_pull_requests?: boolean;
}

export interface Autolink {
  /** The text that starts a reference, such as `TICKET-`. */
  key_prefix: string;
  /** Where a reference links to; `<num>` stands for what follows the prefix. */
  url_template: string;
  /** Whether `<num>` takes letters as well as digits; left out, true (GitHub's default). */
  is_alphanumeric?: boolean;
}

export type RequiredCheck = string | { context: string; integration_id: number | null };

export const checkContext = (check: RequiredCheck) => (typeof check === "string" ? check : check.context);

export interface WorkflowSource {
  /**
   * `local`: the reusable workflows are files of this repository, written once and then the
   * repository's own. `owner/name`: a repository that holds a copy of them. Left out: repokeeper's.
   */
  source?: string;
  /**
   * What to call them at. `exact`: the release of the repokeeper that wrote the file, moved by
   * `repokeeper update`. Anything else is used as written: a tag, a branch or a commit SHA.
   * Left out: the moving major tag of repokeeper, or `main` of a repository of your own.
   */
  ref?: string;
}

export interface Change {
  setting: string;
  from: string;
  to: string;
  apply(api: GitHubApi): Promise<void>;
}

export const RULESET_NAME = "repokeeper";
export const TAG_RULESET_NAME = "repokeeper-tags";
/**
 * Release tags such as v1.2.3. A moving major tag (v1), which some release workflows force-push on
 * each release, is not matched.
 */
export const DEFAULT_RELEASE_TAGS = ["v*.*.*"];
/** The rules of the tag ruleset; any other rule in it is kept as it is. */
const TAG_RULES = ["deletion", "non_fast_forward"] as const;

function expect2xx(response: ApiResponse, what: string, repo: string): ApiResponse {
  if (response.status < 400) return response;
  const message = (response.data as { message?: string } | null)?.message ?? `HTTP ${response.status}`;
  const access =
    response.status === 403 || response.status === 404
      ? `; this needs admin access to ${repo} (a token with the repo scope, or Administration: write)`
      : "";
  throw new ApiError(`${what} failed: ${message}${access}`);
}

const show = (value: unknown) =>
  value === undefined || value === null || value === ""
    ? "(none)"
    : Array.isArray(value)
      ? value.join(", ") || "(none)"
      : String(value);

interface AutolinkRecord extends Required<Autolink> {
  id: number;
}

const describeAutolink = (link: Required<Autolink>) =>
  link.is_alphanumeric ? link.url_template : `${link.url_template} (numbers only)`;

const MERGE_FIELDS = {
  squash: "allow_squash_merge",
  merge_commit: "allow_merge_commit",
  rebase: "allow_rebase_merge",
  delete_branch_on_merge: "delete_branch_on_merge",
  auto_merge: "allow_auto_merge",
} as const;

interface RuleSummary {
  pullRequest: boolean;
  approvals: number;
  /** Each check as `context`, with the app it must come from after an `@`: `@any` for any app. */
  checks: string[];
  upToDate: boolean;
  forcePush: boolean;
  /** The Copilot code review rule, or null when the ruleset has none. */
  copilot: Required<CopilotReview> | null;
}

interface StatusCheck {
  context: string;
  integration_id?: number;
}

interface Rule {
  type: string;
  parameters?: Record<string, unknown> & {
    required_approving_review_count?: number;
    required_status_checks?: StatusCheck[];
    strict_required_status_checks_policy?: boolean;
  };
}

/** The rule types this ruleset manages; any other rule in it is kept as it is. */
const MANAGED_RULES = new Set(["pull_request", "required_status_checks", "non_fast_forward"]);
/** Managed only while `protect.copilot_review` is written. */
const COPILOT_RULE = "copilot_code_review";

const checkKey = (check: StatusCheck) => `${check.context}@${check.integration_id ?? "any"}`;

function summarize(rules: Rule[]): RuleSummary {
  const pr = rules.find((r) => r.type === "pull_request");
  const checks = rules.find((r) => r.type === "required_status_checks");
  const required = checks?.parameters?.required_status_checks ?? [];
  const copilot = rules.find((r) => r.type === COPILOT_RULE);
  return {
    pullRequest: pr !== undefined,
    approvals: pr?.parameters?.required_approving_review_count ?? 0,
    checks: required.map(checkKey).sort(),
    upToDate: required.length > 0 && checks?.parameters?.strict_required_status_checks_policy === true,
    forcePush: !rules.some((r) => r.type === "non_fast_forward"),
    // GitHub may leave out a parameter that is false
    copilot: copilot
      ? {
          review_on_push: copilot.parameters?.review_on_push === true,
          review_draft_pull_requests: copilot.parameters?.review_draft_pull_requests === true,
        }
      : null,
  };
}

function describeCheck(key: string): string {
  const at = key.lastIndexOf("@");
  const [context, app] = [key.slice(0, at), key.slice(at + 1)];
  if (app === String(GITHUB_ACTIONS_APP_ID)) return context;
  return app === "any" ? `${context} (any app)` : `${context} (app ${app})`;
}

function describeRules(summary: RuleSummary | null, branches?: string[]): string {
  if (summary === null) return "(none)";
  const parts = [
    summary.pullRequest ? `pull request required (${summary.approvals} approvals)` : "no pull request required",
    summary.checks.length > 0
      ? `checks: ${summary.checks.map(describeCheck).join(", ")}${summary.upToDate ? " (branch up to date)" : ""}`
      : "no required checks",
    summary.forcePush ? "force push allowed" : "no force push",
  ];
  if (summary.copilot) {
    const extra = [
      summary.copilot.review_on_push ? "each push" : "",
      summary.copilot.review_draft_pull_requests ? "drafts" : "",
    ].filter(Boolean);
    parts.push(`Copilot review${extra.length > 0 ? ` (${extra.join(", ")})` : ""}`);
  }
  // only when it is not the default branch alone, which is what every earlier repokeeper wrote
  if (branches?.some((b) => b !== DEFAULT_BRANCH)) {
    const names = branches.map((b) => (b === DEFAULT_BRANCH ? "the default branch" : b.replace(/^refs\/heads\//, "")));
    parts.push(`on ${names.join(", ")}`);
  }
  return parts.join("; ");
}

const DEFAULT_BRANCH = "~DEFAULT_BRANCH";

/** A branch as a ruleset condition names it: `~DEFAULT_BRANCH` and `refs/...` as written, a name under refs/heads. */
const refOf = (branch: string) =>
  branch.startsWith("~") || branch.startsWith("refs/") ? branch : `refs/heads/${branch}`;

function desiredRules(
  protect: Exclude<GithubSettings["protect"], false | undefined>,
  checks: RequiredCheck[],
  current: Rule[],
): Rule[] {
  const kept = (type: string) => current.find((r) => r.type === type)?.parameters ?? {};
  const rules: Rule[] = [];
  if (protect.require_pull_request ?? true) {
    rules.push({
      type: "pull_request",
      parameters: {
        dismiss_stale_reviews_on_push: false,
        require_code_owner_review: false,
        require_last_push_approval: false,
        required_review_thread_resolution: false,
        // what the ruleset says beyond these, such as the allowed merge methods, stays
        ...kept("pull_request"),
        required_approving_review_count: protect.required_approvals ?? 0,
      },
    });
  }
  if (checks.length > 0) {
    rules.push({
      type: "required_status_checks",
      parameters: {
        ...kept("required_status_checks"),
        strict_required_status_checks_policy: protect.require_up_to_date ?? false,
        required_status_checks: checks.map((check) => {
          const context = checkContext(check);
          const app = typeof check === "string" ? GITHUB_ACTIONS_APP_ID : check.integration_id;
          return app === null ? { context } : { context, integration_id: app };
        }),
      },
    });
  }
  if (!(protect.allow_force_push ?? false)) rules.push({ type: "non_fast_forward" });
  const copilot = protect.copilot_review;
  if (copilot !== undefined && copilot !== false) {
    rules.push({
      type: COPILOT_RULE,
      parameters: {
        review_on_push: false,
        review_draft_pull_requests: false,
        ...kept(COPILOT_RULE),
        ...(copilot === true ? {} : copilot),
      },
    });
  }
  const managed = (type: string) => MANAGED_RULES.has(type) || (copilot !== undefined && type === COPILOT_RULE);
  return [...rules, ...current.filter((rule) => !managed(rule.type))];
}

const sameSummary = (a: RuleSummary, b: RuleSummary) => JSON.stringify(a) === JSON.stringify(b);

export interface PlanOptions {
  /**
   * The text of the repository's workflow files. Given, a required check that no job of them reports
   * is left out of the ruleset, with a warning: a pull request would wait for it forever.
   */
  workflows?: string[];
  warn?: (message: string) => void;
}

const tagRef = (tag: string) => (tag.startsWith("refs/") ? tag : `refs/tags/${tag}`);

function describeTagRules(rules: Rule[] | null, include: string[]): string {
  if (rules === null) return "(none)";
  const has = (type: string) => rules.some((r) => r.type === type);
  const tags = include.map((ref) => ref.replace(/^refs\/tags\//, "")).join(", ") || "(no tags)";
  return `${has("deletion") ? "no deletion" : "deletion allowed"}, ${
    has("non_fast_forward") ? "no force update" : "force update allowed"
  }; on ${tags}`;
}

interface RulesetDetail {
  enforcement?: string;
  conditions?: { ref_name?: { include?: string[]; exclude?: string[] } };
  rules?: Rule[];
  bypass_actors?: unknown[];
}

/** Reads the repository's current settings and lists what differs from `settings`. Reads only. */
export async function planGithub(
  api: GitHubApi,
  owner: string,
  name: string,
  settings: GithubSettings,
  options: PlanOptions = {},
): Promise<Change[]> {
  const repo = `${owner}/${name}`;
  const base = `/repos/${owner}/${name}`;
  const get = async (path: string, what: string, missingOk = false) => {
    const response = await api.request("GET", `${base}${path}`);
    return missingOk && response.status === 404 ? response : expect2xx(response, what, repo);
  };
  const send = async (method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, what: string, body?: unknown) => {
    expect2xx(await api.request(method, `${base}${path}`, body), what, repo);
  };
  const changes: Change[] = [];
  const current = (await get("", `reading ${repo}`)).data as Record<string, unknown>;

  for (const [key, field] of Object.entries(MERGE_FIELDS) as [keyof typeof MERGE_FIELDS, string][]) {
    const want = settings.merge?.[key];
    if (want === undefined || current[field] === want) continue;
    changes.push({
      setting: `merge.${key}`,
      from: show(current[field]),
      to: show(want),
      apply: () => send("PATCH", "", `setting merge.${key}`, { [field]: want }),
    });
  }

  if (settings.description !== undefined && (current.description ?? "") !== settings.description) {
    const description = settings.description;
    changes.push({
      setting: "description",
      from: show(current.description),
      to: show(description),
      apply: () => send("PATCH", "", "setting the description", { description }),
    });
  }

  if (settings.topics !== undefined) {
    const have = (((await get("/topics", "reading topics")).data as { names?: string[] }).names ?? []).slice().sort();
    const want = [...settings.topics].sort();
    if (JSON.stringify(have) !== JSON.stringify(want)) {
      changes.push({
        setting: "topics",
        from: show(have),
        to: show(want),
        apply: () => send("PUT", "/topics", "setting topics", { names: want }),
      });
    }
  }

  const alerts = settings.security?.dependabot_alerts;
  if (alerts !== undefined) {
    const have = (await get("/vulnerability-alerts", "reading Dependabot alerts", true)).status === 204;
    if (have !== alerts) {
      changes.push({
        setting: "security.dependabot_alerts",
        from: show(have),
        to: show(alerts),
        apply: () => send(alerts ? "PUT" : "DELETE", "/vulnerability-alerts", "setting Dependabot alerts"),
      });
    }
  }
  const fixes = settings.security?.dependabot_security_updates;
  if (fixes !== undefined) {
    const response = await get("/automated-security-fixes", "reading Dependabot security updates", true);
    const have = response.status !== 404 && (response.data as { enabled?: boolean } | null)?.enabled === true;
    if (have !== fixes) {
      changes.push({
        setting: "security.dependabot_security_updates",
        from: show(have),
        to: show(fixes),
        apply: () => send(fixes ? "PUT" : "DELETE", "/automated-security-fixes", "setting Dependabot security updates"),
      });
    }
  }

  // free on a public repository; a private one needs GitHub Secret Protection, and GitHub refuses without it
  const analysis = (current.security_and_analysis ?? {}) as Record<string, { status?: string } | undefined>;
  for (const key of ["secret_scanning", "secret_scanning_push_protection"] as const) {
    const want = settings.security?.[key];
    // a token without admin access is not shown the switches; that reads as off, and the write then says so
    const have = analysis[key]?.status === "enabled";
    if (want === undefined || have === want) continue;
    changes.push({
      setting: `security.${key}`,
      from: show(have),
      to: show(want),
      apply: async () => {
        const response = await api.request("PATCH", base, {
          security_and_analysis: { [key]: { status: want ? "enabled" : "disabled" } },
        });
        if (response.status === 422) {
          const message = (response.data as { message?: string } | null)?.message ?? "HTTP 422";
          throw new ApiError(
            `setting security.${key} failed: ${message} (free on a public repository; a private one needs GitHub Secret Protection)`,
          );
        }
        expect2xx(response, `setting security.${key}`, repo);
      },
    });
  }

  const immutable = settings.security?.immutable_releases;
  if (immutable !== undefined) {
    // GitHub documents 404 for "not enabled", and also answers 200 with enabled: false
    const response = await get("/immutable-releases", "reading immutable releases", true);
    const have = response.status !== 404 && (response.data as { enabled?: boolean } | null)?.enabled === true;
    if (have !== immutable) {
      changes.push({
        setting: "security.immutable_releases",
        from: show(have),
        to: show(immutable),
        apply: async () => {
          const response = await api.request(immutable ? "PUT" : "DELETE", `${base}/immutable-releases`);
          if (response.status === 409) {
            const message = (response.data as { message?: string } | null)?.message ?? "HTTP 409";
            throw new ApiError(
              `setting security.immutable_releases failed: ${message} (GitHub refused the change; ` +
                "it may be enforced by the owner of the repository)",
            );
          }
          expect2xx(response, "setting security.immutable_releases", repo);
        },
      });
    }
  }

  const reporting = settings.security?.private_vulnerability_reporting;
  if (reporting !== undefined) {
    if (current.private === true || (current.visibility !== undefined && current.visibility !== "public")) {
      // GitHub answers 404 for a private repository; nothing to read or write there
      options.warn?.(
        `security.private_vulnerability_reporting: ${repo} is ${String(current.visibility ?? "private")}, and GitHub ` +
          "offers private vulnerability reporting on public repositories only; left as it is",
      );
    } else {
      const response = await get("/private-vulnerability-reporting", "reading private vulnerability reporting");
      const have = (response.data as { enabled?: boolean } | null)?.enabled === true;
      if (have !== reporting) {
        changes.push({
          setting: "security.private_vulnerability_reporting",
          from: show(have),
          to: show(reporting),
          apply: async () => {
            const what = "setting security.private_vulnerability_reporting";
            const response = await api.request(reporting ? "PUT" : "DELETE", `${base}/private-vulnerability-reporting`);
            if (response.status === 422) {
              const message = (response.data as { message?: string } | null)?.message ?? "HTTP 422";
              throw new ApiError(`${what} failed: ${message} (GitHub offers it on public repositories only)`);
            }
            expect2xx(response, what, repo);
          },
        });
      }
    }
  }

  if (settings.autolinks !== undefined) {
    const have = (await get("/autolinks", "reading autolinks")).data as AutolinkRecord[];
    const want = settings.autolinks.map((link) => ({ ...link, is_alphanumeric: link.is_alphanumeric ?? true }));
    const create = (link: Required<Autolink>) =>
      send("POST", "/autolinks", `adding autolink ${link.key_prefix}`, {
        key_prefix: link.key_prefix,
        url_template: link.url_template,
        is_alphanumeric: link.is_alphanumeric,
      });
    const remove = (link: AutolinkRecord) =>
      send("DELETE", `/autolinks/${link.id}`, `removing autolink ${link.key_prefix}`);
    for (const link of want) {
      const existing = have.find((h) => h.key_prefix === link.key_prefix);
      if (existing && describeAutolink(existing) === describeAutolink(link)) continue;
      changes.push({
        setting: `autolinks.${link.key_prefix}`,
        from: existing ? describeAutolink(existing) : "(none)",
        to: describeAutolink(link),
        // GitHub has no update for an autolink: a changed one is removed and added again
        apply: async () => {
          if (existing) await remove(existing);
          await create(link);
        },
      });
    }
    for (const existing of have.filter((h) => !want.some((w) => w.key_prefix === h.key_prefix))) {
      changes.push({
        setting: `autolinks.${existing.key_prefix}`,
        from: describeAutolink(existing),
        to: "(none)",
        apply: () => remove(existing),
      });
    }
  }

  // read once, and only when a ruleset is managed
  let rulesets: { id: number; name: string; target?: string }[] | undefined;
  const listRulesets = async () => {
    rulesets ??= (await get("/rulesets?includes_parents=false", "reading rulesets")).data as NonNullable<
      typeof rulesets
    >;
    return rulesets;
  };

  if (settings.protect !== undefined) {
    const list = await listRulesets();
    const existing = list.find((r) => r.name === RULESET_NAME && r.target !== "tag");
    const detail = existing
      ? ((await get(`/rulesets/${existing.id}`, "reading the repokeeper ruleset")).data as RulesetDetail)
      : null;
    const have = detail ? summarize(detail.rules ?? []) : null;
    const haveBranches = detail?.conditions?.ref_name?.include ?? [];
    if (settings.protect === false) {
      if (existing) {
        changes.push({
          setting: "protect",
          from: describeRules(have, haveBranches),
          to: "(none)",
          apply: () => send("DELETE", `/rulesets/${existing.id}`, "removing the repokeeper ruleset"),
        });
      }
    } else {
      let checks = settings.protect.required_checks ?? [];
      if (options.workflows !== undefined) {
        const reported = workflowChecks(options.workflows);
        for (const check of checks.filter((c) => !reportsCheck(reported, checkContext(c)))) {
          options.warn?.(
            `protect.required_checks: no workflow job reports "${checkContext(check)}"; left out, ` +
              "since every pull request would wait for it",
          );
        }
        checks = checks.filter((c) => reportsCheck(reported, checkContext(c)));
      }
      const rules = desiredRules(settings.protect, checks, detail?.rules ?? []);
      const want = summarize(rules);
      const branches = [...new Set((settings.protect.branches ?? [DEFAULT_BRANCH]).map(refOf))];
      const sameBranches = JSON.stringify([...haveBranches].sort()) === JSON.stringify([...branches].sort());
      const upToDate = have !== null && sameSummary(have, want) && detail?.enforcement === "active" && sameBranches;
      if (!upToDate) {
        const body = {
          name: RULESET_NAME,
          target: "branch",
          enforcement: "active",
          conditions: { ref_name: { include: branches, exclude: detail?.conditions?.ref_name?.exclude ?? [] } },
          rules,
          // who may bypass it is the repository's own business
          ...(detail?.bypass_actors !== undefined ? { bypass_actors: detail.bypass_actors } : {}),
        };
        const [method, path, what] = existing
          ? (["PUT", `/rulesets/${existing.id}`, "updating the repokeeper ruleset"] as const)
          : (["POST", "/rulesets", "creating the repokeeper ruleset"] as const);
        const copilotAsked = settings.protect.copilot_review !== undefined && settings.protect.copilot_review !== false;
        changes.push({
          setting: "protect",
          from: describeRules(have, haveBranches),
          to: describeRules(want, branches),
          apply: async () => {
            const response = await api.request(method, `${base}${path}`, body);
            if (response.status < 400 || response.status >= 500 || !copilotAsked) {
              expect2xx(response, what, repo);
              return;
            }
            // GitHub may refuse the Copilot rule (no Copilot on the account, an older server): write
            // the rest of the ruleset, with the Copilot rule it had before, if any
            const before = (detail?.rules ?? []).find((r) => r.type === COPILOT_RULE);
            const rules = body.rules.filter((r) => r.type !== COPILOT_RULE).concat(before ? [before] : []);
            const retry = await api.request(method, `${base}${path}`, { ...body, rules });
            if (retry.status >= 400) expect2xx(response, what, repo);
            const message = (response.data as { message?: string } | null)?.message ?? `HTTP ${response.status}`;
            options.warn?.(
              `protect.copilot_review: GitHub refused the Copilot code review rule (${message}); the ruleset ` +
                "was written without the new rule. It may need Copilot code review on the account that owns " +
                `${repo}; remove protect.copilot_review or set it to false to stop proposing it`,
            );
          },
        });
      }
    }
  }

  if (settings.protect_tags !== undefined) {
    const existing = (await listRulesets()).find((r) => r.name === TAG_RULESET_NAME && r.target === "tag");
    const detail = existing
      ? ((await get(`/rulesets/${existing.id}`, "reading the repokeeper-tags ruleset")).data as RulesetDetail)
      : null;
    const haveRules = detail ? (detail.rules ?? []) : null;
    const haveTags = detail?.conditions?.ref_name?.include ?? [];
    if (settings.protect_tags === false) {
      if (existing) {
        changes.push({
          setting: "protect_tags",
          from: describeTagRules(haveRules, haveTags),
          to: "(none)",
          apply: () => send("DELETE", `/rulesets/${existing.id}`, "removing the repokeeper-tags ruleset"),
        });
      }
    } else {
      const patterns =
        (settings.protect_tags === true ? undefined : settings.protect_tags.tags) ?? DEFAULT_RELEASE_TAGS;
      const tags = [...new Set(patterns.map(tagRef))];
      const managed = new Set<string>(TAG_RULES);
      // never a creation rule: release-please and tag pushes create the tags
      const rules: Rule[] = [
        ...TAG_RULES.map((type) => ({ type })),
        ...(haveRules ?? []).filter((r) => !managed.has(r.type)),
      ];
      const upToDate =
        haveRules !== null &&
        TAG_RULES.every((type) => haveRules.some((r) => r.type === type)) &&
        detail?.enforcement === "active" &&
        JSON.stringify([...haveTags].sort()) === JSON.stringify([...tags].sort());
      if (!upToDate) {
        const body = {
          name: TAG_RULESET_NAME,
          target: "tag",
          enforcement: "active",
          conditions: { ref_name: { include: tags, exclude: detail?.conditions?.ref_name?.exclude ?? [] } },
          rules,
          // who may bypass it is the repository's own business
          ...(detail?.bypass_actors !== undefined ? { bypass_actors: detail.bypass_actors } : {}),
        };
        const [method, path, what] = existing
          ? (["PUT", `/rulesets/${existing.id}`, "updating the repokeeper-tags ruleset"] as const)
          : (["POST", "/rulesets", "creating the repokeeper-tags ruleset"] as const);
        changes.push({
          setting: "protect_tags",
          from: describeTagRules(haveRules, haveTags),
          to: describeTagRules(rules, tags),
          apply: () => send(method, path, what, body),
        });
      }
    }
  }
  return changes;
}
