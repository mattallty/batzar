# Account store migrations

The migrations of the two regional account stores, `ACCOUNTS_EU` and `ACCOUNTS_US`. Both databases share this directory, so that they always have the same schema. The first tables arrive with Owner sign-in.

Apply them with `pnpm --filter @batzar/api migrate` (local) or `pnpm --filter @batzar/api migrate:remote` (the deployed databases). See [`apps/api/README.md`](../../README.md#storage).
