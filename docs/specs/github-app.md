# Spec: the GitHub App

Status: phases 1 and 2 are built. With its secrets set, the Worker acts as the App.

## Why

- GitHub does not notify people about their own comments, so owner-token questions are silent and look like the
  owner's.
- D11 questions always need a person, so they must notify.
- Installation tokens last one hour and cover only installed repositories. Apps, unlike fine-grained personal tokens,
  can read the Checks API.

## The App

- **Name:** `sophon-factory`, private to `zhongeric`, installed on `zhongeric/sophon` and `zhongeric/droplet`.
- **Permissions:** read and write: Contents, Pull requests, Issues, Actions (for rerun-failed-jobs). Read: Commit
  statuses, Checks.
- **Events:** Issue comments, Issues, Pull requests, Workflow runs, Statuses, Check suites. Webhook off until phase 3.
- **Worker secrets:** `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (PKCS#8, for Web Crypto).

## Design

- **Tokens.** `runs.ts` gets GitHub clients from a token provider, not `GITHUB_TOKEN`. It signs a JWT with the App
  key (RS256, Web Crypto), finds the repository installation, and keeps its installation token until 5 minutes before
  expiry. Without the App, a run stops before work, with the install link.
- **Posts.** Comments, PRs and commits come from `sophon-factory[bot]`. Only user-level questions post (D11), with
  `@login` mentions of the answerers.
- **Answers.** Only unedited `/answer` comments from `ALLOWED_USERS` count, never bot comments.
- **Webhook.** One App webhook (one URL, secret `GITHUB_APP_WEBHOOK_SECRET`, checked on each delivery) replaces
  each repository webhook.
- **CI.** Installation token pushes start workflows, and runs can read the Checks API.
- **Local runs** keep the user's `gh` login.

## Rollout

1. Token provider, `GITHUB_TOKEN` fallback without App secrets. Check whether GitHub marks bot commits verified. Exit:
   a sophon development run posts only as the bot.
2. Questions mention the answerers. Exit: a posted question notifies the owner.
3. App webhook and secret. Exit: `/develop` on an issue starts a run without a repository webhook.
4. Remove `GITHUB_TOKEN` and repository webhook docs. Exit: the Worker has no personal token.
