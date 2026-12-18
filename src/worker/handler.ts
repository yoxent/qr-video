import { createApp, type Authenticate } from './app'
import type { Env } from './auth'

/**
 * Runs the app. Shared by the Cloudflare Worker entry and the Vercel function
 * entry. Better Auth routes serve themselves from `/api/auth/*` and handle
 * their own errors, so this catch covers only unexpected app failures.
 */
export function createHandler(authenticate?: Authenticate) {
  const app = createApp(authenticate)
  return async (request: Request, env: Env): Promise<Response> => {
    try {
      return await app.fetch(request, env)
    } catch {
      return Response.json(
        { error: 'The app is unavailable. Please try again later.' },
        {
          status: 503,
          headers: { 'Cache-Control': 'private, no-store' },
        },
      )
    }
  }
}
