# Backend CI/CD

## Pipeline

- Every push and pull request installs the lockfile dependencies, validates the Prisma schema, syntax-checks the service entry points, lints changed JavaScript files, and runs the dry-run pool, Trend Surge portfolio, and Breakout Storm candle recovery tests on Node.js 22.
- A successful push to `development` deploys the exact validated commit to `/opt/quantara-dev/be`.
- A successful push to `staging` deploys the exact validated commit to `/opt/quantara-staging/be`.
- Production deploys are manual: run the workflow from branch `main` and choose `production`.
- The deploy job uses the existing VPS deploy scripts, then requires `/api/v1/health` to respond before succeeding.

The remote BE checkout must already exist, contain its `.env`, and be able to fetch this repository. Deployment runs the existing Prisma migration and PM2 reload path; production keeps its DB backup and migration drift checks.

## GitHub configuration

Create GitHub Environments named `development`, `staging`, and `production`. Add these environment secrets to each one:

| Secret | Value |
| --- | --- |
| `DEPLOY_SSH_HOST` | VPS SSH host/IP used by the deploy scripts |
| `DEPLOY_SSH_USER` | Server account allowed to run the existing PM2 and migration commands |
| `DEPLOY_SSH_PRIVATE_KEY` | Dedicated deployment private key |
| `DEPLOY_SSH_KNOWN_HOSTS` | Verified `known_hosts` entry for `DEPLOY_SSH_HOST` |

Add a required reviewer to the `production` environment and restrict its deployment branches to `main`. The workflow only offers production from `main`, and the environment protection is the approval gate. Use a restricted account if it can perform the required PM2, database backup, and migration operations; the current server scripts have historically used a privileged account.

The remote checkout also needs its own read-only GitHub deploy key or equivalent credential. The Actions SSH key only opens the VPS; it is not used by the VPS to fetch repository code.

## Existing lint debt and integration test

The full-repository `npm run lint` currently reports pre-existing errors and warnings, so CI lints only files changed by the push or pull request. Once the existing lint debt is cleaned up, this can be switched to the full lint command.

The full `npm test` suite currently fails 5 of 128 test files: `exchangeSymbols.test.js`, `real-backtest-service.test.js`, `smc-lowtf-atr-gate.test.js`, `smc-scalp-funnel-repro.test.js`, and `wyckoff-btcusdt-file-backtest.test.js`. The last test requires the ignored `backtest-reports/btcusdt_data` fixture. `npm run test:core` also includes the failing `exchangeSymbols.test.js`. These remain visible as repository test debt; the deploy gate runs the three focused dry-run/portfolio regressions and does not alter those unrelated tests.

`test/security-fixes.test.js` intentionally skips when test JWT/encryption credentials are absent. CI supplies a dummy `DATABASE_URL` for Prisma validation and generation but does not connect to a database or use production credentials.

## Activation

Add the secrets and environment protection before pushing/merging these workflow changes into `development` or `staging`; otherwise CI can pass while the deploy job fails for missing secrets. Pull requests and other branches run CI but never deploy.
