import { createApp, type Authenticate } from './app'
import { getAuth, type Env } from './auth'

/**
 * Runs the app behind the Freebuff auth wrapper. Shared by the Cloudflare
 * Worker entry and the Vercel function entry.
 */
export function createHandler(authenticate?: Authenticate) {
  const app = createApp(authenticate)
  return async (request: Request, env: Env): Promise<Response> => {
    try {
      const handle = (req: Request) => Promise.resolve(app.fetch(req, env))
      const auth = getAuth(env)
      // SDK auth routes and refreshed cookies run before app routes or static assets.
      return await (auth ? auth.wrap(handle)(request) : handle(request))
    } catch {
      return Response.json(
        { error: 'Sign-in setup is unavailable. Please try again later.' },
        {
          status: 503,
          headers: { 'Cache-Control': 'private, no-store' },
        },
      )
    }
  }
}
