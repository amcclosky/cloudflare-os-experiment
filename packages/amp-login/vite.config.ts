// Vite+ per-package settings. See packages/custom-gatekeeper/vite.config.ts for why `build` and
// `test` are tasks rather than package.json scripts, and what each exclusion buys.
import { withVitestTask } from '@gadgets/scripts/vitest-task'

const ownDist = { pattern: '!dist/**', base: 'package' } as const

const wranglerScratch = { pattern: '!**/.wrangler/**', base: 'workspace' } as const

export default withVitestTask(
  {
    run: {
      tasks: {
        build: {
          command: 'tsc',
          cache: {
            input: [{ auto: true }, ownDist, wranglerScratch],
            output: ['dist/**'],
          },
        },
      },
    },
  },
  // The bridge's protocol runs on plain WebCrypto, so its tests need no Workers pool.
  'vitest run src/bridge.test.ts',
)
