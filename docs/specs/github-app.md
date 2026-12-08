# Spec: the GitHub App

Status: phases 1 and 2 are built. The Worker calls GitHub as the App `sophon-factory` when its secrets are set.

## Why

- With the token of the owner, each post looks as if the owner wrote it, and GitHub does not notify a person about
  their own comments. With D11, a posted question always needs a person, so it must notify them.
- An installation token lasts one hour and covers only the installed repositories. An App can also read the Checks API,
  which fine-grained personal tokens cannot.

## The App

| | |
| --- | --- |
| Name | `sophon-factory`, private to `zhongeric` |
| Installed on | `zhongeric/sophon` and `zhongeric/droplet` |
| Permissions | Contents, Pull requests, Issues and Actions: read and write (rerun-failed-jobs needs Actions write). Commit statuses and Checks: read. |
| Events | Issue comments, Issues, Pull requests, Workflow runs, Statuses, Check suites. The webhook is off until phase 3. |
| Secrets | `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` on the Worker. The key is PKCS#8, as Web Crypto needs. |

## Design

- **Tokens.** `runs.ts` builds the GitHub client from a token provider, not from `GITHUB_TOKEN`. The provider signs
  a JWT with the App key (RS256, Web Crypto), finds the installation of the repository and gets an installation token.
  It keeps the token until 5 minutes before it expires. For a repository without the App, the run stops before any
  work and gives the install link.
- **Posts.** Comments, PRs and commits come from `sophon-factory[bot]`. A posted question mentions the answerers
  (`@login`). Only questions of the user level post (D11).
- **Answers.** No change: only unedited `/answer` comments from `ALLOWED_USERS` count, never those of the bot.
- **Webhook.** One App webhook with one secret, `GITHUB_APP_WEBHOOK_SECRET`, replaces the webhook of each repository.
- **CI.** Pushes with an installation token start workflows, as pushes with a personal token do. The run can also
  read CI from the Checks API.
- **Local runs** keep the `gh` login of the user.

## Rollout

| Phase | Change | Exit |
| --- | --- | --- |
| 1 | The token provider. `GITHUB_TOKEN` stays as the fallback when the App secrets are not set. | A development run on sophon where each post comes from the bot. Find out if GitHub marks the commits of the bot as verified. |
| 2 | Questions mention the answerers. | A posted question notifies the owner. |
| 3 | The App webhook, with its own secret. | `/develop` on an issue starts a run without a webhook on the repository. |
| 4 | Remove `GITHUB_TOKEN` and the docs of the webhook for each repository. | The Worker has no personal token. |
