# Account store migrations

The migrations of the two regional account stores, `ACCOUNTS_EU` and `ACCOUNTS_US`. Both databases share this directory, so that they always have the same schema. `0001` holds Agent registrations, `0002` Owners, their sessions, passkeys and Workspaces, `0003` claim ceremonies and claimed Agents, `0004` the Projects of each Workspace.

Apply them with `pnpm --filter @batzar/api migrate` (local) or `pnpm --filter @batzar/api migrate:remote` (the deployed databases). See [`apps/api/README.md`](../../README.md#storage).
