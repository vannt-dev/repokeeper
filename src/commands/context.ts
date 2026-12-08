import { existsSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_FILE } from "../config/load.js";
import type { RepokeeperConfig } from "../config/types.js";
import { ConfigError, UsageError } from "../errors.js";
import { repoInfo } from "../git.js";
import { type GitHubApi, readApi } from "../github/api.js";
import { repoVisibility } from "../github/visibility.js";
import type { ModuleContext, RepoInfo } from "../model.js";
import { platformFor } from "../platforms/index.js";
import { getStackPack } from "../stacks/index.js";
import { stackDirectory } from "../stacks/support.js";

/**
 * The context every module plans from. `api` is asked whether the repository is public, and only when a
 * module needs to know; without one, the REST API with the token of the environment, if there is one.
 */
export async function buildContext(
  root: string,
  config: RepokeeperConfig,
  repo?: RepoInfo,
  api?: GitHubApi,
): Promise<ModuleContext> {
  const platform = platformFor(config.platform);
  const unsupported = config.stacks.find((id) => !platform.stacks.includes(id));
  if (unsupported) {
    throw new UsageError(
      `stack "${unsupported}" is not supported on ${platform.id} yet (supported: ${platform.stacks.join(", ")})`,
    );
  }
  const stacks = await Promise.all(
    config.stacks.map(async (id) => {
      // `directory` is read here, for every stack alike; the rest of the options are the stack's own
      const { directory: _directory, ...options } = config.stack_options[id] ?? {};
      const directory = stackDirectory(id, config.stack_options[id] ?? {});
      if (directory === undefined) return getStackPack(id).resolve(root, options);
      if (platform.id !== "github") {
        throw new UsageError(
          `a stack in a folder of its own (stack_options.${id}.directory) is not supported on ${platform.id} yet`,
        );
      }
      if (!existsSync(join(root, directory))) {
        throw new ConfigError(`${CONFIG_FILE}: stack_options.${id}.directory: the folder ${directory} does not exist`);
      }
      return { ...(await getStackPack(id).resolve(join(root, directory), options)), directory };
    }),
  );
  const known = repo ?? (await repoInfo(root, config.platform));
  return { config, stacks, platform, repo: await withVisibility(known, config, api) };
}

/**
 * The repository with its visibility, read from GitHub when `modules.scorecard` needs it: Scorecard
 * publishes the results of public repositories only. Read the same way by init, update and check, so
 * they plan the same files.
 */
async function withVisibility(repo: RepoInfo, config: RepokeeperConfig, api?: GitHubApi): Promise<RepoInfo> {
  if (repo.visibility !== undefined || !config.modules.scorecard || config.platform !== "github" || !repo.owner) {
    return repo;
  }
  return { ...repo, visibility: await repoVisibility(api ?? (await readApi()), repo.owner, repo.name) };
}
