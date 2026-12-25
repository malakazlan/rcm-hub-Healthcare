# RCM Hub: working notes

The plan, the design and the specification of the slice in work are in the documents
repository (`rcm-hub-docs`, private). Read its `context/STATUS.md` first ("Build state");
slices are specified in its `design/slices/`. Where that repository is the folder above
this one, these are `../context/` and `../design/`.

## Commands

- `pnpm check` — what changed since `origin/main`; `--all` everything; `--fix` writes fixes.
- `node --test <file>` — one test file. Tests are `*.test.ts`, Node's own runner.
- "Done" means `pnpm check` passed on the committed change (it writes the stamp the
  `pre-push` hook asks for).

## Layout

- `apps/` programs that run; `packages/` libraries; `workers/` sandboxed children.
- `tools/check` the check command; `tools/hooks` git hooks and edit guards;
  `tools/structure` tests of the repository itself.

## Rules with no exceptions

- One slice, one branch off fresh `main`, one pull request. Never stack, never force-push,
  never commit or push to `main`.
- Tests first, seen failing; then the code. A bug fix starts with a failing test.
- Only code, `README.md` and this file are tracked. No document, no design, no local
  settings: those belong to the documents repository.
- No mention of AI tools or assistants in code, comments, commits or pull requests.
- No secrets and no secret-shaped test values in any commit. Invented data only.
- Dependencies: only those the slice's specification lists (section 11).
- TypeScript that Node runs by removing types: no enums, decorators, parameter
  properties or path aliases. Imports carry the `.ts` extension.
- Look up a tool's options in its current documentation, not from memory.
- When a defect happens, add a test or a lint rule, not a paragraph here.
- Tests leave nothing behind: no container, no process, no file outside the repository.

## Pull request body

Why (one or two lines); what changed; proof (commands and counts); not done; not
verified. Professional, neither long nor short.
