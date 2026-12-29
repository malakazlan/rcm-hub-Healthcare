# page-read

The child that reads the words of one picture, or how it is turned. It is started by the runner
of `@rcm/sandbox` over one file, and answers in the form of `@rcm/read-child-contract`.

Run `uv sync --locked` once in this folder: `uv` fetches the pinned Python and the one pinned
package, as a finished build only. The tests are in `packages/read-child-test`.

The two models in `models/` are files of this repository: nothing fetches them. They come from
`tessdata_fast` at the commit that `pins.json` names, with the SHA-256 of each.
