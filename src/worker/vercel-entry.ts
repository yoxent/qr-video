import type { Authenticate } from './app'
import type { Env } from './auth'
import { createHandler } from './handler'
import { vercelEnv } from './vercel'

/**
 * Source for the Vercel function. `bun run build:api` bundles this file into
 * `api/index.js` so Vercel deploys one self-contained function. Vercel detects
 * functions in `api/` before the build runs, so `api/index.js` must be committed.
 */
export function createVercelFunction(
  authenticate?: Authenticate,
  getEnv: () => Env = vercelEnv,
) {
  const handle = createHandler(authenticate)
  return {
    fetch(request: Request): Promise<Response> {
      return handle(request, getEnv())
    },
  }
}

export default createVercelFunction()
