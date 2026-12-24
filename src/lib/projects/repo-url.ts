/**
 * Reduce any GitHub repo reference the app stores or receives to a single
 * comparable key: lowercase `owner/repo`.
 *
 * `projects.repo_url` is free text (onboarding, settings form, CLI init), so
 * the same repo shows up as `https://github.com/Owner/Repo`, with a trailing
 * slash, with `.git`, as an SSH remote, or as a deep link into the repo.
 * GitHub treats owner and repo names case-insensitively.
 *
 * Returns null for anything that is not a github.com repo, so callers can
 * fail closed.
 */
export function normalizeGitHubRepo(value: unknown): string | null {
  if (typeof value !== 'string') return null

  const match = value
    .trim()
    .match(/^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|git@github\.com:)([^/\s?#]+)\/([^/\s?#]+)/i)
  if (!match) return null

  const owner = match[1]
  const repo = match[2].replace(/\.git$/i, '')
  if (!owner || !repo) return null

  return `${owner}/${repo}`.toLowerCase()
}
