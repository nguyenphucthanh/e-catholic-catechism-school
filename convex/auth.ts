import { v } from 'convex/values'
import {
  action,
  env,
  internalAction,
  internalMutation,
  mutation,
} from './_generated/server'
import {
  hashPassword,
  isPasswordPolicyValid,
  sha256Hex,
  verifyPassword,
} from './lib/password'
import { internal } from './_generated/api'
import { AUTH_ERRORS } from './lib/errors'
import { getAuthedRequester } from './lib/authz'
import {
  ATTEMPT_WINDOW_MS,
  LOCKOUT_DURATION_MS,
  MAX_FAILED_LOGIN_ATTEMPTS,
  RESET_LOCKOUT_FIELDS,
} from './lib/accountLockout'
import {
  TOKEN_TTL_SECONDS,
  createSession,
  newSessionSecret,
  revokeSessions,
  signSessionJwt,
} from './lib/sessions'
import type { MutationCtx } from './_generated/server'
import type { Doc, Id } from './_generated/dataModel'

export {
  ATTEMPT_WINDOW_MS,
  LOCKOUT_DURATION_MS,
  MAX_FAILED_LOGIN_ATTEMPTS,
  RESET_LOCKOUT_FIELDS,
}

// Records a failed password attempt; returns true when the account is now locked.
async function recordFailedAttempt(
  ctx: MutationCtx,
  account: Doc<'accounts'>,
  now: number,
): Promise<boolean> {
  // An elapsed lockout also restarts the count, so the first miss after it
  // ends can't re-lock the account straight away.
  const isWindowExpired =
    !account.lastFailedLoginAt ||
    now - account.lastFailedLoginAt > ATTEMPT_WINDOW_MS ||
    (account.lockoutUntil !== undefined && account.lockoutUntil <= now)
  const attempts = isWindowExpired ? 1 : (account.failedLoginAttempts ?? 0) + 1

  const locked = attempts >= MAX_FAILED_LOGIN_ATTEMPTS
  await ctx.db.patch('accounts', account._id, {
    failedLoginAttempts: attempts,
    lastFailedLoginAt: now,
    // Clear a stale elapsed lockout; otherwise it keeps resetting the count
    // above and the account could never lock again.
    lockoutUntil: locked ? now + LOCKOUT_DURATION_MS : undefined,
  })
  return locked
}

const loginResultValidator = v.object({
  accountType: v.union(v.literal('catechist'), v.literal('student')),
  userDocId: v.union(v.id('catechists'), v.id('students')),
  loginId: v.string(),
  memberId: v.string(),
  fullName: v.string(),
  role: v.union(v.literal('admin'), v.literal('user'), v.null()),
  mustChangePassword: v.boolean(),
  sessionId: v.id('sessions'),
})

const failureValidator = v.object({
  success: v.literal(false),
  error: v.string(),
})

// bcrypt cost-12 hash of a throwaway string; only used to equalize timing.
const DUMMY_BCRYPT_HASH =
  '$2b$12$yUQbje46dyzBg1qndMObhO1NBSb6ceuOFA1JF0lB988L8jjHPfRXu'

// bcrypt is far too slow for the 1s mutation limit, so passwords are verified
// and hashed in actions; the mutations around them only touch the database.
// The attempt is counted as failed *before* verification and cleared on
// success, so parallel guesses can't outrun the lockout.
export const beginLogin = internalMutation({
  args: { loginId: v.string() },
  returns: v.union(
    v.null(),
    v.object({ accountId: v.id('accounts'), passwordHash: v.string() }),
  ),
  handler: async (ctx, { loginId }) => {
    const account = await ctx.db
      .query('accounts')
      .withIndex('by_login_id', (q) => q.eq('loginId', loginId))
      .unique()
    const now = Date.now()

    if (
      !account ||
      !account.isActive ||
      account.isDeleted ||
      (account.lockoutUntil && account.lockoutUntil > now)
    ) {
      return null
    }

    await recordFailedAttempt(ctx, account, now)
    return { accountId: account._id, passwordHash: account.passwordHash }
  },
})

export const completeLogin = internalMutation({
  args: {
    accountId: v.id('accounts'),
    verifiedHash: v.string(),
    upgradedHash: v.optional(v.string()),
    secretHash: v.string(),
  },
  returns: v.union(v.null(), loginResultValidator),
  handler: async (
    ctx,
    { accountId, verifiedHash, upgradedHash, secretHash },
  ): Promise<LoginResult | null> => {
    const account = await ctx.db.get('accounts', accountId)
    // The account may have changed while the password was being verified.
    if (
      !account ||
      !account.isActive ||
      account.isDeleted ||
      account.passwordHash !== verifiedHash
    ) {
      return null
    }

    // Reset failed attempts & lockout on successful login
    const updates: Partial<Doc<'accounts'>> = {
      lastLoginAt: Date.now(),
      ...RESET_LOCKOUT_FIELDS,
    }
    if (upgradedHash) {
      updates.passwordHash = upgradedHash
    }
    await ctx.db.patch('accounts', account._id, updates)

    const mustChangePassword = account.mustChangePassword ?? false
    const sessionId = await createSession(ctx, {
      accountId: account._id,
      secretHash,
    })

    if (account.accountType === 'catechist') {
      const catechist = await ctx.db.get(
        'catechists',
        account.userRefId as Id<'catechists'>,
      )
      if (!catechist) throw new Error(AUTH_ERRORS.USER_NOT_FOUND)
      return {
        accountType: 'catechist',
        userDocId: account.userRefId,
        loginId: account.loginId,
        memberId: catechist.memberId,
        fullName: catechist.fullName,
        role: catechist.role,
        mustChangePassword,
        sessionId,
      }
    } else {
      const student = await ctx.db.get(
        'students',
        account.userRefId as Id<'students'>,
      )
      if (!student) throw new Error(AUTH_ERRORS.USER_NOT_FOUND)
      return {
        accountType: 'student',
        userDocId: account.userRefId,
        loginId: account.loginId,
        memberId: student.studentCode,
        fullName: student.fullName,
        role: null,
        mustChangePassword,
        sessionId,
      }
    }
  },
})

export type LoginResult = {
  accountType: 'catechist' | 'student'
  userDocId: Id<'catechists'> | Id<'students'>
  loginId: string
  memberId: string
  fullName: string
  role: 'admin' | 'user' | null
  mustChangePassword: boolean
  sessionId: Id<'sessions'>
}

// Returned to the client once; only its hash is stored.
export type LoginResultWithSecret = LoginResult & { sessionSecret: string }

// RECAPTCHA_ALLOWED_HOSTNAMES: comma-separated; unset/empty = any hostname.
export function parseAllowedHostnames(raw: string | undefined): Array<string> {
  return (raw ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
}

export async function verifyRecaptcha(
  token: string,
  secretKey: string,
  allowedHostnames: ReadonlyArray<string> = [],
): Promise<boolean> {
  try {
    const params = new URLSearchParams()
    params.append('secret', secretKey)
    params.append('response', token)

    const response = await fetch(
      'https://www.google.com/recaptcha/api/siteverify',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: params.toString(),
      },
    )

    if (!response.ok) {
      return false
    }

    const data = (await response.json()) as {
      success: boolean
      score?: number
      action?: string
      hostname?: string
    }

    // A token minted on another site passes every other check, so pin it to
    // our own hostnames when configured.
    if (
      allowedHostnames.length > 0 &&
      !allowedHostnames.includes((data.hostname ?? '').toLowerCase())
    ) {
      return false
    }

    return Boolean(
      data.success &&
      typeof data.score === 'number' &&
      data.score >= 0.5 &&
      data.action === 'login',
    )
  } catch {
    return false
  }
}

// Keeps oversized inputs from burning bcrypt/sha256 CPU.
const MAX_LOGIN_ID_LENGTH = 100
const MAX_LOGIN_PASSWORD_LENGTH = 200

function assertLoginInputBounds(loginId: string, password: string) {
  if (
    loginId.length > MAX_LOGIN_ID_LENGTH ||
    password.length > MAX_LOGIN_PASSWORD_LENGTH
  ) {
    throw new Error(AUTH_ERRORS.INVALID_CREDENTIALS)
  }
}

export const loginWithRecaptcha = action({
  args: {
    loginId: v.string(),
    password: v.string(),
    recaptchaToken: v.optional(v.string()),
  },
  returns: v.object({
    ...loginResultValidator.fields,
    sessionSecret: v.string(),
  }),
  handler: async (
    ctx,
    { loginId, password, recaptchaToken },
  ): Promise<LoginResultWithSecret> => {
    assertLoginInputBounds(loginId, password)

    // Fail closed: a missing key must not silently turn the captcha off.
    // Local/dev deployments opt out explicitly with RECAPTCHA_DISABLED=true.
    if (env.RECAPTCHA_DISABLED !== 'true') {
      const secretKey = env.RECAPTCHA_SECRET_KEY
      if (!secretKey || !recaptchaToken) {
        throw new Error(AUTH_ERRORS.RECAPTCHA_FAILED)
      }
      const isHuman = await verifyRecaptcha(
        recaptchaToken,
        secretKey,
        parseAllowedHostnames(env.RECAPTCHA_ALLOWED_HOSTNAMES),
      )
      if (!isHuman) {
        throw new Error(AUTH_ERRORS.RECAPTCHA_FAILED)
      }
    }

    const account = await ctx.runMutation(internal.auth.beginLogin, { loginId })

    // Unknown, inactive and locked accounts burn the same bcrypt time and get
    // the same error as a wrong password, so none of them can be told apart.
    const { valid, legacy } = await verifyPassword(
      password,
      account?.passwordHash ?? DUMMY_BCRYPT_HASH,
    )
    if (!account || !valid) {
      throw new Error(AUTH_ERRORS.INVALID_CREDENTIALS)
    }

    const { secret, secretHash } = await newSessionSecret()
    const result: LoginResult | null = await ctx.runMutation(
      internal.auth.completeLogin,
      {
        accountId: account.accountId,
        verifiedHash: account.passwordHash,
        upgradedHash: legacy ? hashPassword(password) : undefined,
        secretHash,
      },
    )
    if (!result) {
      throw new Error(AUTH_ERRORS.INVALID_CREDENTIALS)
    }

    return { ...result, sessionSecret: secret }
  },
})

// Same split as login: count the attempt, verify in the action, then commit.
export const beginChangePassword = internalMutation({
  args: {},
  returns: v.union(
    v.object({
      success: v.literal(true),
      passwordHash: v.string(),
      locksOnFailure: v.boolean(),
    }),
    failureValidator,
  ),
  handler: async (ctx) => {
    // Only the logged-in user's own account (identity propagates from the action).
    const me = await getAuthedRequester(ctx)
    const account = await ctx.db.get('accounts', me.session.accountId)

    if (!account || !account.isActive || account.isDeleted) {
      return {
        success: false as const,
        error: AUTH_ERRORS.INVALID_CREDENTIALS,
      }
    }

    const now = Date.now()
    if (account.lockoutUntil && account.lockoutUntil > now) {
      return { success: false as const, error: AUTH_ERRORS.ACCOUNT_LOCKED }
    }

    const locksOnFailure = await recordFailedAttempt(ctx, account, now)
    return {
      success: true as const,
      passwordHash: account.passwordHash,
      locksOnFailure,
    }
  },
})

// Called once the old password is verified. Without newHash it only clears the
// attempt counted by beginChangePassword (the new password was rejected).
export const completeChangePassword = internalMutation({
  args: { verifiedHash: v.string(), newHash: v.optional(v.string()) },
  returns: v.boolean(),
  handler: async (ctx, { verifiedHash, newHash }) => {
    const me = await getAuthedRequester(ctx)
    const account = await ctx.db.get('accounts', me.session.accountId)
    if (!account || account.passwordHash !== verifiedHash) return false

    await ctx.db.patch('accounts', account._id, {
      ...RESET_LOCKOUT_FIELDS,
      ...(newHash && { passwordHash: newHash, mustChangePassword: false }),
    })
    // Keep the caller's own session; sign out everywhere else.
    if (newHash) await revokeSessions(ctx, account._id, me.session._id)
    return true
  },
})

export const changePassword = action({
  args: {
    oldPassword: v.string(),
    newPassword: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, { oldPassword, newPassword }): Promise<null> => {
    const attempt:
      | { success: true; passwordHash: string; locksOnFailure: boolean }
      | { success: false; error: string } = await ctx.runMutation(
      internal.auth.beginChangePassword,
      {},
    )
    if (!attempt.success) {
      throw new Error(attempt.error)
    }

    // Same cap as login, so an oversized value can't burn bcrypt CPU.
    const valid =
      oldPassword.length <= MAX_LOGIN_PASSWORD_LENGTH &&
      (await verifyPassword(oldPassword, attempt.passwordHash)).valid
    if (!valid) {
      throw new Error(
        attempt.locksOnFailure
          ? AUTH_ERRORS.ACCOUNT_LOCKED
          : AUTH_ERRORS.CURRENT_PASSWORD_INCORRECT,
      )
    }

    // Checked after verifying oldPassword so it can't be used to probe the password.
    const rejection =
      newPassword === oldPassword
        ? AUTH_ERRORS.NEW_PASSWORD_SAME_AS_CURRENT
        : !isPasswordPolicyValid(newPassword)
          ? AUTH_ERRORS.PASSWORD_INVALID
          : null

    const committed: boolean = await ctx.runMutation(
      internal.auth.completeChangePassword,
      {
        verifiedHash: attempt.passwordHash,
        newHash: rejection ? undefined : hashPassword(newPassword),
      },
    )
    if (rejection) {
      throw new Error(rejection)
    }
    if (!committed) {
      throw new Error(AUTH_ERRORS.CURRENT_PASSWORD_INCORRECT)
    }
    return null
  },
})

async function getValidSession(
  ctx: MutationCtx,
  sessionId: Id<'sessions'>,
  secret: string,
) {
  const session = await ctx.db.get('sessions', sessionId)
  if (
    !session ||
    session.revokedAt ||
    session.expiresAt <= Date.now() ||
    !constantTimeEqual(await sha256Hex(secret), session.secretHash)
  ) {
    throw new Error(AUTH_ERRORS.SESSION_INVALID)
  }
  return session
}

/**
 * Exchanges a session secret for a short-lived JWT (Convex caps self-signed
 * tokens at 1h). The client calls this from its setAuth token fetcher.
 */
export const issueToken = mutation({
  args: { sessionId: v.id('sessions'), secret: v.string() },
  returns: v.string(),
  handler: async (ctx, { sessionId, secret }): Promise<string> => {
    const session = await getValidSession(ctx, sessionId, secret)
    const account = await ctx.db.get('accounts', session.accountId)
    if (!account || account.isDeleted || !account.isActive) {
      throw new Error(AUTH_ERRORS.SESSION_INVALID)
    }
    const remainingSeconds = Math.floor((session.expiresAt - Date.now()) / 1000)
    return await signSessionJwt(
      ctx,
      { sub: `${account.accountType}|${account.userRefId}`, sid: sessionId },
      Math.max(1, Math.min(TOKEN_TTL_SECONDS, remainingSeconds)),
    )
  },
})

export const logout = mutation({
  args: { sessionId: v.id('sessions'), secret: v.string() },
  returns: v.null(),
  handler: async (ctx, { sessionId, secret }) => {
    await getValidSession(ctx, sessionId, secret)
    await ctx.db.patch('sessions', sessionId, { revokedAt: Date.now() })
    return null
  },
})

const RECOVERY_FAILED_MESSAGE = 'Recovery failed'

// ponytail: constant-time compare via padding, not node:crypto (must run in default runtime)
function constantTimeEqual(a: string, b: string): boolean {
  const maxLength = Math.max(a.length, b.length)
  const paddedA = a.padEnd(maxLength, '\0')
  const paddedB = b.padEnd(maxLength, '\0')
  let mismatch = a.length === b.length ? 0 : 1
  for (let i = 0; i < maxLength; i++) {
    mismatch |= paddedA.charCodeAt(i) ^ paddedB.charCodeAt(i)
  }
  return mismatch === 0
}

// Convex mutations are single transactions: throwing rolls back every write
// made earlier in the same call, including an audit-log insert. To log a
// failed attempt AND report failure to the caller, the attempt (writes) and
// the throw must live in separate transactions — hence action + internalMutation
// instead of a single mutation.
export const attemptBreakGlassReset = internalMutation({
  args: {
    loginId: v.string(),
    code: v.string(),
    newPassword: v.string(),
    newHash: v.string(),
    breakGlassCode: v.string(),
  },
  returns: v.object({ success: v.boolean() }),
  handler: async (
    ctx,
    { loginId, code, newPassword, newHash, breakGlassCode },
  ) => {
    const logFailure = () =>
      ctx.db.insert('breakGlassRecovery', {
        at: Date.now(),
        loginId,
        success: false,
      })

    // Failure rows store attacker-controlled text; bound it.
    if (
      loginId.length > MAX_LOGIN_ID_LENGTH ||
      !isPasswordPolicyValid(newPassword)
    ) {
      return { success: false }
    }

    const alreadyUsed = await ctx.db
      .query('breakGlassRecovery')
      .withIndex('by_success', (q) => q.eq('success', true))
      .first()
    if (alreadyUsed) {
      await logFailure()
      return { success: false }
    }

    if (!constantTimeEqual(code, breakGlassCode)) {
      await logFailure()
      return { success: false }
    }

    const account = await ctx.db
      .query('accounts')
      .withIndex('by_login_id', (q) => q.eq('loginId', loginId))
      .unique()

    if (
      !account ||
      !account.isActive ||
      account.isDeleted ||
      account.accountType !== 'catechist'
    ) {
      await logFailure()
      return { success: false }
    }

    const catechist = await ctx.db.get(
      'catechists',
      account.userRefId as Id<'catechists'>,
    )
    if (!catechist || catechist.role !== 'admin') {
      await logFailure()
      return { success: false }
    }

    // Also clears the lockout: being locked out is why this path gets used.
    await ctx.db.patch('accounts', account._id, {
      passwordHash: newHash,
      mustChangePassword: true,
      ...RESET_LOCKOUT_FIELDS,
    })
    await revokeSessions(ctx, account._id)
    await ctx.db.insert('breakGlassRecovery', {
      at: Date.now(),
      loginId,
      success: true,
    })
    return { success: true }
  },
})

/**
 * Break-glass admin password recovery — last-resort tool invoked from the
 * Convex dashboard/CLI by a developer/ops person, never from the app UI.
 * Internal on purpose: a public action would let anyone on the internet
 * guess BREAK_GLASS_CODE and spam failure rows.
 * Guarded by BREAK_GLASS_CODE (env var) and a one-time-use gate: once a
 * success row exists in breakGlassRecovery, all further attempts are
 * rejected until a human deletes that row (and rotates BREAK_GLASS_CODE).
 * All rejections throw an identical generic message to avoid leaking why
 * an attempt failed or whether a given loginId exists.
 */
export const resetAdminPassword = internalAction({
  args: {
    loginId: v.string(),
    code: v.string(),
    newPassword: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, { loginId, code, newPassword }) => {
    const breakGlassCode = env.BREAK_GLASS_CODE
    if (!breakGlassCode) {
      throw new Error(RECOVERY_FAILED_MESSAGE)
    }

    const result: { success: boolean } = await ctx.runMutation(
      internal.auth.attemptBreakGlassReset,
      {
        loginId,
        code,
        newPassword,
        newHash: hashPassword(newPassword),
        breakGlassCode,
      },
    )

    if (!result.success) {
      throw new Error(RECOVERY_FAILED_MESSAGE)
    }
    return null
  },
})
