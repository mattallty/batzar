# Account store migrations

The migrations of the two regional account stores, `ACCOUNTS_EU` and `ACCOUNTS_US`. Both databases share this directory, so that they always have the same schema. `0001` holds Agent registrations, `0002` Owners, their sessions, passkeys and Workspaces, `0003` claim ceremonies and claimed Agents, `0004` the Projects of each Workspace, `0005` what the lifecycle of a claimed Agent needs: its current registration, when its identity expires and when it was last active, `0006` registrations on behalf of an Owner (`service_auth`) and the address each names until its Claim, `0007` the authorisation of MCP clients: registrations of the type `oauth`, and the tables of Better Auth's OAuth provider and JWT plugins (clients, consents, refresh and access tokens, key sets).

Apply them with `pnpm --filter @batzar/api migrate` (local) or `pnpm --filter @batzar/api migrate:remote` (the deployed databases). See [`apps/api/README.md`](../../README.md#storage).
