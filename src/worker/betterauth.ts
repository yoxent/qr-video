import { betterAuth, type BetterAuthOptions } from 'better-auth'
import { normalizeEmail, type AuthEngine } from './auth'

export type AuthEngineConfig = {
  origin: string
  ownerEmail: string
  googleClientId: string
  googleClientSecret: string
  secret: string
  database: BetterAuthOptions['database']
}

/**
 * Builds the self-hosted Better Auth engine for Google sign-in. Only the
 * allowlisted, verified owner email may create a user, link an account, or
 * sign in. Account linking is disabled, so a second Google account with the
 * same email cannot attach to the owner user.
 */
export function createAuthEngine(config: AuthEngineConfig): AuthEngine {
  const ownerEmail = normalizeEmail(config.ownerEmail)
  const auth = betterAuth({
    baseURL: config.origin,
    secret: config.secret,
    database: config.database,
    trustedOrigins: [config.origin],
    socialProviders: {
      google: {
        clientId: config.googleClientId,
        clientSecret: config.googleClientSecret,
        prompt: 'select_account',
        requireEmailVerification: true,
      },
    },
    account: {
      accountLinking: { enabled: false },
    },
    user: {
      validateUserInfo: ({ user }) => {
        const email = typeof user.email === 'string' ? normalizeEmail(user.email) : ''
        if (!email || email !== ownerEmail) {
          return {
            error: 'not_allowed',
            errorDescription: 'This Google account is not allowed to sign in.',
          }
        }
        if (user.emailVerified !== true) {
          return {
            error: 'email_not_verified',
            errorDescription: 'This Google account is not allowed to sign in.',
          }
        }
        return
      },
    },
    // Any error without an explicit errorCallbackURL lands on the app root.
    onAPIError: {
      errorURL: `${new URL(config.origin).origin}/`,
    },
  })

  return {
    handler: (request) => auth.handler(request),
    async getSession(request) {
      const session = await auth.api.getSession({ headers: request.headers })
      if (!session) return null
      return {
        user: {
          id: session.user.id,
          email: session.user.email,
          name: session.user.name || undefined,
          emailVerified: session.user.emailVerified,
        },
      }
    },
  }
}
