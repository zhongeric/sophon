# Spec: the GitHub App

Status: phases 1 and 2 are built.

## Why

- GitHub does not notify a person of their own comments. With the owner token, a question (D11) is silent and each
  post looks like the owner wrote it.
- An installation token lasts one hour, covers only installed repositories, and can read the Checks API.

## The App

| | |
| --- | --- |
| Name | `sophon-factory`, private to `zhongeric` |
| Installed on | `zhongeric/sophon`, `zhongeric/droplet` |
| Permissions | Read and write: Contents, Pull requests, Issues, Actions (rerun-failed-jobs). Read: Commit statuses, Checks. |
| Events | Issue comments, Issues, Pull requests, Workflow runs, Statuses, Check suites. Off until phase 3. |
| Secrets | `GITHUB_APP_ID`, and `GITHUB_APP_PRIVATE_KEY` in PKCS#8 (Web Crypto). |

## Design

- **Tokens.** The token provider of `runs.ts` signs a JWT with the App key (RS256), finds the installation of the
  repository, and keeps its token until 5 minutes before expiry. Without the App, the run stops before any work and
  gives the install link.
- **Posts** come from `sophon-factory[bot]`. A `user` question (D11) mentions the answerers.
- **Answers.** Only unedited `/answer` comments from `ALLOWED_USERS` count, never bot comments.
- **Webhook.** One App webhook replaces the repository webhooks. Each delivery must match `GITHUB_APP_WEBHOOK_SECRET`.
- **CI.** Pushes with an installation token start workflows.
- **Local runs** keep the `gh` login.

## Rollout

| Phase | Change | Exit |
| --- | --- | --- |
| 1 | The token provider, with `GITHUB_TOKEN` as the fallback without App secrets. Check if bot commits are verified. | Bot posts on sophon. |
| 2 | Questions mention the answerers. | The owner gets a notification. |
| 3 | The App webhook. | `/develop` works without a repository webhook. |
| 4 | Remove `GITHUB_TOKEN` and repository webhook docs. | No personal token. |

## Private swarm runs

The [swarm API](swarm-worker.md) requires the admin token. It reads a pinned issue and repository with GitHub
access. No App label starts a swarm. Questions and checked artifacts stay behind the admin API.
The separate [scout and submission commands](research-release.md) use the local GitHub CLI and explicit approval.
