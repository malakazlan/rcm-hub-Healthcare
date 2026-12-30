# RCM Hub

RCM Hub is a billing operations platform for medical billing companies that serve practices in the United States. It is meant to bring a billing company's daily work on claims, payments and follow-up into one place, across all the practices it serves. "RCM Hub" is a working name.

## Status

Early development. The repository holds its tooling (the `check` command, the git hooks, the lint rules and the pipeline), the logger, a generator of invented people, the database roles and migrations, the declaration of every table with its generated rights and row policies, monthly tables made ahead by the migration run, the connection pooler's settings generated from the roles, the one helper that locks rows in one order, the signed scope that every row policy reads (its key, its readers, and the pinned list of every database function), the first product tables (firms, practices, accounts, sessions, roles and assignments) with the function that opens a scope from a session token, the one function through which product code reaches the database (a transaction under that scope, through the pooler), a test suite that reads and writes every declared table as callers of another firm, of another practice, without the permission and without a scope, with a generator that makes a valid row for every table, the interface server with its health route, the one route by which an operation is called (`POST /api/op/<name>`, which answers that nobody is signed in until sign-in exists) and the one for the bytes of an upload (`PUT /api/upload/<practice>/<upload>/<offset>`), and a web application with a start page. There is no product screen yet.

## Stack

TypeScript on Node.js, Fastify, and React with Vite; ESLint, Prettier and Node's own test runner for the checks. Planned: Zod and PostgreSQL. Node runs the TypeScript sources of the server and the tools directly, so they have no compile step.

## Requirements

- Node.js 22.18 or later in the 22 line
- pnpm 10.34.5 or later in the 10 line
- [uv](https://docs.astral.sh/uv/) 0.11.32 or later: run `uv sync --locked` once in `workers/page-draw` and once in `workers/page-read`, which fetches the pinned Python and the packages of each
- git
- Docker, or a container runtime with the same command line (name it in `CONTAINER_CLI`): the database tests start a PostgreSQL 18 in a container and remove it

## Getting started

```sh
git clone https://github.com/malakazlan/rcm-hub-Healthcare.git
cd rcm-hub-Healthcare
pnpm install
pnpm check --all
pnpm dev
```

`pnpm install` also switches on the git hooks. `pnpm dev` prints the address of the start page, http://127.0.0.1:5173. No setting is needed; these environment variables change a default:

| Variable                   | What it sets                                                               | Default          |
| -------------------------- | -------------------------------------------------------------------------- | ---------------- |
| `PORT`                     | The port of the interface server                                           | 4100             |
| `WEB_PORT`                 | The port of the web application's development server                       | 5173             |
| `BUILD`                    | The build the server names: `dev` or a commit hash                         | `dev`            |
| `LISTEN_HOST`              | The IPv4 or IPv6 address the interface server listens on                   | `127.0.0.1`      |
| `RCM_DATABASE_URL`         | The pooler's address, as `rcm_application`; without it, health checks only | None             |
| `RCM_DATABASE_CONNECTIONS` | How many database connections the server may hold, 1 to 60                 | 60               |
| `RCM_FILE_STORE_DIR`       | The directory of the stored files; with `RCM_UPLOAD_DIR`, or neither       | None: no files   |
| `RCM_UPLOAD_DIR`           | The directory of uploads that are not complete, apart from the store       | None: no files   |
| `RCM_DOWNLOAD_DIR`         | Where a file is checked before it leaves; mode 0700, apart from both       | None: no route   |
| `RCM_PAGE_CACHE_DIR`       | Where drawn pages stand; mode 0700, apart from all others                  | None: no pages   |
| `RCM_PAGE_CACHE_BYTES`     | With it: how much they may take, 104857600 to 1099511627776 bytes          | None: no start   |
| `RCM_SANDBOX_DIR`          | With it: where the child that draws runs; mode 0700, apart from all        | None: no start   |
| `RCM_PAGE_DRAW_VENV`       | With it: the `.venv` that `uv sync --locked` made in `workers/page-draw`   | None: no start   |
| `RCM_PAGE_DRAW_CODE`       | With it: the folder `workers/page-draw/page_draw`                          | None: no start   |
| `RCM_NSJAIL`               | The program of the jail of a child; only `dev` runs one without it         | None             |
| `RCM_PROFILE`              | `dev`, or `start`, under which only the files of a list are received       | `dev`            |
| `RCM_ACCEPTED_FILES`       | That list, under `start` alone: a file with one SHA-256 in hex a line      | None             |
| `RCM_ORIGIN`               | Our address, `https://host[:port]`; with the secret, sessions are on       | None: signed out |
| `RCM_PROOF_SECRET_FILE`    | The secret of the proofs: a file of 32 bytes that its owner alone reads    | None: signed out |
| `RCM_RESOLVE_DATABASE_URL` | With sessions on: the pooler as `rcm_resolve`, with its certificate        | None: no start   |
| `RCM_RESOLVE_CONNECTIONS`  | How many connections the server may hold for that, 1 to 5                  | 5                |
| `RCM_PROXY_HOPS`           | How many proxies of ours stand before the server, 0 to 3                   | 0                |
| `BROWSER_BIN`              | The Edge, Chrome or Chromium that `pnpm screens` starts                    | The one it finds |

## Commands

| Command               | What it does                                                                                                          |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `pnpm dev`            | Starts the interface server and the web application; ends both when one ends                                          |
| `pnpm screens`        | With `pnpm dev` running, takes pictures of each page into `screens/`                                                  |
| `pnpm check`          | Checks what changed since `origin/main`; types and structure are always whole                                         |
| `pnpm check --all`    | Checks everything, as the pipeline does; `--shard 1/3` runs a part of the tests and does not open a push              |
| `pnpm check --fix`    | Writes the format and lint fixes, then checks                                                                         |
| `pnpm schema`         | Builds the database from nothing and rewrites `packages/schema/schema.sql` and `function-bodies.json`                 |
| `pnpm deploy:context` | Fetches and checks what an image pins, and writes the folder it is built from: `pnpm deploy:context <image> [folder]` |
| `pnpm deploy:publish` | Builds both images of a commit, pushes them to the registry and prints their digests; for the pipeline                |
| `pnpm deploy:stack`   | Writes `deploy/compose.yaml`; with `check`, holds the four values of a deployment against their form                  |
| `pnpm migration`      | Drafts a migration file: `pnpm migration <words> [schema.table ...]`                                                  |

A release runs the one-time commands of `deploy/compose.yaml` in this order, and goes on only after an exit code of 0: `rcm-certificates` (the first time), `rcm-keyroot` (once in the life of the database of the keys: it refuses when there is a root), then with the containers started `rcm-roles`, `rcm-keyroles`, `rcm-migrate`, `rcm-keymigrate`, `rcm-keyinit`, `rcm-operations`, `rcm-check`, `rcm-keycheck`. A set of certificates of before the key service is made again with `--replace`, before the containers are started. A set of before `rcm_resolve` was a login is made again too, with `--together rcm_application,rcm_resolve`: the server holds both. A server whose certificates are older than the secret of the proofs runs `rcm-certificates` once more before `RCM_ORIGIN` is set: with `--proof-secret api`, as `deploy/compose.yaml` gives it, it adds that secret and changes nothing else. `rcm-operations` makes the operations, the audit actions and the step kinds of the database equal to the lists in code. What differs is named, and nothing written, by `docker compose run --rm rcm-operations node apps/api/src/release.ts check`, by hand or on a schedule.

The steps of `pnpm check` are format, lint, types, tests, structure and secrets. The secrets step also reads every commit of the branch. Each failure ends with a line that says how to fix it.

## Repository layout

| Path              | Holds                                                                         |
| ----------------- | ----------------------------------------------------------------------------- |
| `apps/`           | Programs that run: the interface server and the web application               |
| `packages/`       | Libraries shared by the apps and the workers                                  |
| `workers/`        | Processes that do background work                                             |
| `deploy/`         | What is deployed: the two images, and the Compose file that runs them         |
| `tools/check`     | The `check` command                                                           |
| `tools/deploy`    | The `deploy:context`, `deploy:publish` and `deploy:stack` commands            |
| `tools/dev`       | The `dev` command                                                             |
| `tools/hooks`     | The git hooks and the edit guards                                             |
| `tools/lint`      | Our lint rules: what each kind of package may import, log calls               |
| `tools/scan`      | The scan for personal data and secrets in what a program wrote                |
| `tools/screens`   | The `screens` command and its list of pages                                   |
| `tools/structure` | Tests of the repository itself: dependencies, licences, colours, pipeline     |
| `versions.json`   | The Node.js, pnpm and PostgreSQL lines in use, and the day their support ends |

## How changes are made

1. Create a branch from an up-to-date `main`. Commits and pushes to `main` are refused.
2. Write the test first, then the code.
3. Commit, then run `pnpm check`. A push is refused until the commit has passed.
4. Open a pull request. The pipeline runs `pnpm check --all` in three jobs, each with a part of the tests; a change is merged only when it is green and reviewed.

After a change is on `main` and its check has passed, the pipeline publishes the images of the database and of the application, each under the commit as its one tag, to the repository's packages (`ghcr.io`). The summary of that run names each by its digest, which is the name a deployment uses.

## Data rule

Invented data only. No real patient data may appear in this repository, its tests or its issues.

## License

Proprietary. All rights reserved.
