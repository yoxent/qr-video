import type { ExecutionContext } from 'hono'
import { createApp, type AppOptions, type Authenticate } from './app'
import type { Env } from './auth'

/**
 * Runs the app. Shared by the Cloudflare Worker entry and the Vercel function
 * entry. Better Auth routes serve themselves from `/api/auth/*` and handle
 * their own errors, so this catch covers only unexpected app failures.
 */
export function createHandler(authenticate?: Authenticate, options?: AppOptions) {
  const app = createApp(authenticate, options)
  return async (
    request: Request,
    env: Env,
    executionCtx?: ExecutionContext,
  ): Promise<Response> => {
    try {
      return await app.fetch(request, env, executionCtx)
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
