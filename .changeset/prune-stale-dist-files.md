---
'kimaki': patch
---

The npm package no longer ships stale compiled files. Earlier releases included JavaScript from source files that were already deleted (for example `dist/mainmast.js` and `dist/probe-live.tmp.js`), because `tsc` never removes outputs of deleted sources.

Packing now runs a `prepack` step that deletes every `dist` file without a matching `src` file and the incremental build cache, then builds every file again. The tarball holds exactly one `dist/*.js` per `src/*.ts`. A normal `pnpm build` still deletes nothing, so a running bot and its OpenCode plugin keep loading from `dist`.

Fixes #278
