# Production release procedure

This is the repeatable form of the procedure that released `0e0074a` and `f75ab0a`. It replaces the
manual "clear the hold, run `vercel redeploy`, poll `/api/build`, restore the hold" sequence, and it
can be rehearsed with `--dry-run` before it touches anything.

## Preconditions

- A clean checkout of the reviewed commit; the script refuses a dirty tree or a different `HEAD`.
- An authenticated Vercel CLI with access to project `ui-delight-maker`, and the deployment id of
  the canceled production build for that commit (`dpl_?圳). The build must be Git-sourced so
`/api/build` reports the real commit ??a local upload would report nothing.
- Database work finished and verified separately. This script never migrates or seeds.

## Release

```bash
export CLIENTOPS_RELEASE_SHA=<40-hex reviewed commit>
export CLIENTOPS_RELEASE_DEPLOYMENT=dpl_<canceled production build>

bun run release:production --dry-run      # prints the plan, mutates nothing
bun run release:production               # performs the release
```

The script:

1. asserts `HEAD` is the reviewed commit and the tree is clean;
2. asserts the deployment belongs to the production project and carries that commit;
3. asserts the production build hold is exactly its known command;
4. clears the hold, rebuilds the Git source for production, and polls
   `https://ui-delight-maker.vercel.app/api/build` until it serves the reviewed commit;
5. runs `smoke-production.ts` against that commit — a release whose smoke fails is reported as
   failed, because the hash alone does not prove the headers or the signed-out guards survived;
6. restores the hold in a `finally` block, including when the rebuild, the poll or the smoke fails;
7. prints one JSON object (also on failure) for the release ticket.

The hold is the control that stops an ordinary merge from deploying; the script clears it only for
the duration of the rebuild and always puts it back.

## Verify

The release runs the smoke check itself. It can also be run on its own, for example after a rollback:

```bash
bun run smoke:production --expect <40-hex>
```

The smoke checks the served commit, the rotating nonce CSP, `permissions-policy`, the absence of
`unsafe-eval`, and that `/quotes`, `/job-sheets` and `/admin` still redirect signed-out visitors to
`/login` (following their canonicalising hop). It sends no credentials and no POST.

## Rollback

Promote the previous known-good deployment (read-only until you decide), then restore the hold:

```bash
vercel promote <previous dpl> --scope ynwaforevers-projects
```

Migrations are additive and are not reversed by a deployment rollback; restoring a snapshot is a
separate approved operation.

## Notes

- The dashboard build command is still `bun run build`, which would migrate and seed. The committed
  `vercel.json` overrides it with the source-only command, and the deployment record proves which
  one ran. Never release by removing `vercel.json`.
- `CLIENTOPS_SEED_ON_DEPLOY` stays `0` for production.

## UAT sync

`.github/workflows/uat-sync.yml` deploys every push to `main` to the isolated UAT project, moves
`clientops-uat-20260930.vercel.app`, and verifies `/api/build` against the pushed sha.

It is inert until a `VERCEL_TOKEN` repository secret exists: without it the job prints a notice,
skips every deploy step and exits green, so a merge is never blocked on a missing secret. Add a
Vercel personal token with access to the `clientops-uat-20260930` project to enable it, then run the
workflow once with **Run workflow** to confirm.
