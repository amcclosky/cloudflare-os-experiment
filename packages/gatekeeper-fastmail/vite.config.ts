// Vite+ per-package settings. `vitest.config.ts` beside this file is vitest's own config (vitest
// prefers it over this one); this file exists only to declare the `build`, `build:configurator`
// and `test` tasks that `vp run` executes.
//
// Both are tasks rather than package.json scripts because each reads a path it also writes, and vp
// declines to cache such a task: `tsc` emits into `dist/`, which automatic tracking otherwise counts
// as an input of the same package, and every `vitest run` rewrites its scratch paths and reads them
// back on the next run. vp forbids a task and a script sharing a name, so the `build` and `test`
// scripts are gone -- `vp run -F gatekeeper-fastmail <task>` is what replaces them.
//
// `test` is upstream's shared vitest task (`@gadgets/scripts/vitest-task`, linked from the submodule): the
// vitest and wrangler scratch exclusions, the hang watchdog, and the env it fingerprints. See
// cloudflare-os/scripts/vitest-task-vite-config.ts for the full accounting of each path.
import configurator from '@gadgets/scripts/gatekeeper-configurator'
import { vitestTask } from '@gadgets/scripts/vitest-task'

// This package's own `tsc` output. Package-relative, not workspace-wide: a sibling's `dist/` may be
// a real input via its `exports`.
const ownDist = { pattern: '!dist/**', base: 'package' } as const

// The capnweb-validate build tree wrangler writes. Derived from tracked sources, so dropping it from
// the fingerprint loses nothing.
const wranglerScratch = { pattern: '!**/.wrangler/**', base: 'workspace' } as const

/**
 * Upstream's configurator tasks generate `src/generated/*-configurator-ui.txt`, the frame's HTML,
 * which the Worker imports, so `build` and `test` both depend on them.
 */
export default {
  run: {
    tasks: {
      ...configurator.run.tasks,
      build: {
        command: 'tsc',
        dependsOn: ['build:configurator'],
        // Under `cache` since vite-plus 1.0 (voidzero-dev/vite-task#749).
        cache: {
          input: [{ auto: true }, ownDist, wranglerScratch],
          output: ['dist/**'],
        },
      },
      test: { ...vitestTask('vitest run'), dependsOn: ['build:configurator'] },
    },
  },
}
