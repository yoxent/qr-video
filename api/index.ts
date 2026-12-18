import type { Authenticate } from '../src/worker/app'
import type { Env } from '../src/worker/auth'
import { createHandler } from '../src/worker/handler'
import { vercelEnv } from '../src/worker/vercel'

/**
 * The Vercel function. vercel.json rewrites /api/* and /auth/freebuff/* here,
 * and /e/{slug} to the static AR page. The default export uses the real
 * environment; the factory exists so local checks can inject a test database.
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
