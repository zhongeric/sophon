# Provider request limits (SG5)

Set a rolling limit on model requests per minute. Choose values that match the account.
The example below permits 24 Claude requests and 12 Codex requests per minute across local runs.

```sh
export SOPHON_PROVIDER_RPM='{"claude":24,"codex":12}'
./sophon swarm --repo ../app --ask-file ask.md --parallel 8
```

- Valid keys are `claude`, `codex` and `antigravity` (Gemini). Each value must be a positive integer.
  An omitted provider has no local limit. Without `SOPHON_PROVIDER_RPM` the existing behavior continues.
- Export the same settings for every process that shares an account, including resumed runs.
  These host settings do not change a run ledger or its budget.
- Node uses one SQLite database at `~/.sophon/provider-limits.sqlite`. To change the directory,
  set `SOPHON_LIMITS_DIR` to the same absolute path on the local machine for all processes.
  Set `SOPHON_PROVIDER_ACCOUNT` to an optional, stable account label to separate independent accounts.
  The default label is `default`. Keep the same label when a key rotates. Never give it a token.
- The limit applies to each provider and label together. Models, API keys and plan logins share
  that capacity. The database holds a hash of the provider and label, request times and rate settings.
  When processes disagree, the lower cap remains in force for a minute after its last use.
- Admission happens before each HTTP request, including retries. A failed or interrupted send can
  consume a reservation. An HTTP request can be cancelled while waiting. On a Codex plan,
  NanoCode requests admission before each model message, including on a reused WebSocket.
  The handshake alone does not use a reservation. The socket admission hook has no cancellation signal.
- The limit counts requests. Turn concurrency, token quotas, spend and server throttling are separate.
  A custom transport that replaces the signed dispatcher must implement its own admission.
  Different machines and Worker deployments have separate stores.
