import type { GitHubApi } from "./api.js";

export type Visibility = "public" | "private" | "internal";

/**
 * Whether GitHub shows the repository to everyone. A 404 reads as not public: GitHub shows a public
 * repository to anyone, with a token or without, and answers 404 for one the token may not see or that
 * does not exist yet. null when GitHub gave no answer: no network, a rate limit, an outage.
 */
export async function repoVisibility(api: GitHubApi, owner: string, name: string): Promise<Visibility | null> {
  let response: Awaited<ReturnType<GitHubApi["request"]>>;
  try {
    response = await api.request("GET", `/repos/${owner}/${name}`);
  } catch {
    return null;
  }
  if (response.status === 404) return "private";
  if (response.status !== 200) return null;
  const data = response.data as { visibility?: unknown; private?: unknown } | null;
  const visibility = data?.visibility;
  if (visibility === "public" || visibility === "private" || visibility === "internal") return visibility;
  if (typeof data?.private === "boolean") return data.private ? "private" : "public";
  return null;
}
