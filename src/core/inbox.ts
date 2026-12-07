// The inbox of D21 as the Worker gives it (src/cloudflare/inbox.ts) and the remote CLI reads it (src/node/remote.ts).

export type InboxKind = 'question' | 'failed' | 'blocked' | 'error' | 'ready'

/** An item that waits for the user. `repository` is owner/repo. */
export type InboxItem = { kind: InboxKind; repository: string; number: number; cause: string; link: string }

/** An installation, a repository or an item that the inbox cannot read. */
export type InboxSkip = { what: string; reason: string }

export type Inbox = { items: InboxItem[]; skipped: InboxSkip[] }
