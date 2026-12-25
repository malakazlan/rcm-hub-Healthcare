# RCM Hub

RCM Hub is a billing operations platform for medical billing companies that serve practices in the United States. It is meant to bring a billing company's daily work on claims, payments and follow-up into one place, across all the practices it serves. "RCM Hub" is a working name.

## Status

Early development. The repository holds its tooling (the `check` command, the git hooks, the lint rules and the pipeline), the logger, and the database roles and migrations. There is no program to run yet.

## Stack

Planned: TypeScript on Node.js, Fastify, Zod, React with Vite, and PostgreSQL. In place today: TypeScript, ESLint, Prettier and Node's own test runner. Node runs the TypeScript sources directly, so there is no compile step.

## Requirements

- Node.js 22.18 or later in the 22 line
- pnpm 10.34.5 or later in the 10 line
- git
- Docker, or a container runtime with the same command line (name it in `CONTAINER_CLI`): the database tests start a PostgreSQL 18 in a container and remove it

## Getting started

```sh
git clone https://github.com/malakazlan/rcm-hub-Healthcare.git
cd rcm-hub-Healthcare
pnpm install
pnpm check --all
```

`pnpm install` also switches on the git hooks. No settings are needed yet; when they are, copy `.env.example` to `.env`.

## Commands

| Command            | What it does                                                                  |
| ------------------ | ----------------------------------------------------------------------------- |
| `pnpm check`       | Checks what changed since `origin/main`; types and structure are always whole |
| `pnpm check --all` | Checks everything, as the pipeline does                                       |
| `pnpm check --fix` | Writes the format and lint fixes, then checks                                 |
| `pnpm schema`      | Builds the database from nothing and rewrites `packages/schema/schema.sql`    |

The steps are format, lint, types, tests, structure and secrets. The secrets step also reads every commit of the branch. Each failure ends with a line that says how to fix it.

## Repository layout

| Path              | Holds                                                                         |
| ----------------- | ----------------------------------------------------------------------------- |
| `apps/`           | Programs that run: the server and the web applications                        |
| `packages/`       | Libraries shared by the apps and the workers                                  |
| `workers/`        | Processes that do background work                                             |
| `tools/check`     | The `check` command                                                           |
| `tools/hooks`     | The git hooks and the edit guards                                             |
| `tools/lint`      | Our lint rules: what each kind of package may import, log calls               |
| `tools/structure` | Tests of the repository itself: dependencies, licences, pipeline              |
| `versions.json`   | The Node.js, pnpm and PostgreSQL lines in use, and the day their support ends |

## How changes are made

1. Create a branch from an up-to-date `main`. Commits and pushes to `main` are refused.
2. Write the test first, then the code.
3. Commit, then run `pnpm check`. A push is refused until the commit has passed.
4. Open a pull request. The pipeline runs `pnpm check --all`; a change is merged only when it is green and reviewed.

## Data rule

Invented data only. No real patient data may appear in this repository, its tests or its issues.

## License

Proprietary. All rights reserved.
