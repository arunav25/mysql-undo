# Spike

Throwaway code for the first experiments with the binary log reader. It is not exported, not built and not packed (see `files` in `package.json`).
The restore here is not the future `apply`: it has no conflict check and no row locks.
Output goes to `spike/output/` (git-ignored). Servers come only from `test/helpers/servers.ts`.
