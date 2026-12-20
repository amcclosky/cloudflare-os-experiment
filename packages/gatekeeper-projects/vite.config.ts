// Vite+ per-package settings: the `build`, `build:app`, `build:configurator` and `test` tasks that
// `vp run` executes. `vitest.config.ts` is vitest's own config, and `vite.app.config.ts` the
// Projects page's build. See packages/gatekeeper-fastmail/vite.config.ts for why each is a task
// rather than a package.json script.
import configurator from '@gadgets/scripts/gatekeeper-configurator'
import { vitestTask } from '@gadgets/scripts/vitest-task'

const ownDist = { pattern: '!dist/**', base: 'package' } as const
const wranglerScratch = { pattern: '!**/.wrangler/**', base: 'workspace' } as const
const appOutputs = [
  { pattern: '!**/dist-app/**', base: 'workspace' },
  { pattern: '!**/src/generated/**', base: 'workspace' },
] as const

/**
 * The Worker imports `src/generated/app.txt` (the Projects page) and
 * `src/generated/projects-configurator-ui.txt` (the project picker), so `build` and `test` both
 * depend on the tasks that write them.
 */
export default {
  run: {
    tasks: {
      ...configurator.run.tasks,
      'build:app': {
        command: 'tsc -p tsconfig.app.json && node build-app.ts',
        cache: {
          input: [{ auto: true }, ...appOutputs, wranglerScratch],
          output: ['dist-app/**', 'src/generated/app.txt'],
        },
      },
      build: {
        command: 'tsc',
        dependsOn: ['build:configurator', 'build:app'],
        cache: {
          input: [{ auto: true }, ownDist, wranglerScratch],
          output: ['dist/**'],
        },
      },
      test: { ...vitestTask('vitest run'), dependsOn: ['build:configurator', 'build:app'] },
    },
  },
}
