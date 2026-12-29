# page-draw

The child that surveys and draws the pages of a received file. It is started by the runner of
`@rcm/sandbox` over one file, and answers in the form of `@rcm/page-child-contract`.

Run `uv sync --locked` once in this folder: `uv` fetches the pinned Python and the two pinned
packages, as finished builds only. The tests are in `packages/page-child-test`.
