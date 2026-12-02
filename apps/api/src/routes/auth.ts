import crypto from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { AppError, type PlanId, type TeamRole } from '@soundverse/shared';
import {
  hashPassword,
  hashToken,
  signSessionToken,
  verifyPassword,
  verifySessionToken,
  type SessionPayload,
} from '../auth/password.js';
import { recordAuditLog } from '../auth/rbac.js';
import type { AppConfig } from '../config.js';
import { withTransaction } from '../db/pool.js';
import { newId } from '../utils/ids.js';

export const SESSION_COOKIE_NAME = 'sv_session';

export interface AuthContext {
  userId: string;
  accountId: string;
  email: string;
  name: string;
  role: TeamRole;
  plan: PlanId;
  accountName: string;
}

export async function requireSession(
  req: FastifyRequest,
  pool: Pool,
  config: AppConfig,
): Promise<AuthContext> {
  const cookieToken = req.cookies?.[SESSION_COOKIE_NAME];
  const authHeader = req.headers.authorization;
  const bearerToken =
    authHeader && authHeader.startsWith('Bearer sv_sess_')
      ? authHeader.slice('Bearer sv_sess_'.length).trim()
      : undefined;

  const rawToken = bearerToken || cookieToken;
  if (!rawToken) {
    throw new AppError({
      statusCode: 401,
      type: 'authentication_error',
      code: 'unauthenticated',
      message: 'Authentication required. Please log in.',
    });
  }

  const payload: SessionPayload | null = verifySessionToken(rawToken, config.sessionSecret);
  if (!payload) {
    throw new AppError({
      statusCode: 401,
      type: 'authentication_error',
      code: 'invalid_session',
      message: 'Session is invalid or expired.',
    });
  }

  const res = await pool.query<{
    user_id: string;
    email: string;
    name: string;
    email_verified_at: Date | null;
    account_id: string;
    account_name: string;
    plan: PlanId;
    role: TeamRole;
  }>(
    `SELECT u.id AS user_id, u.email, u.name, u.email_verified_at,
            a.id AS account_id, a.name AS account_name, a.plan, m.role
     FROM users u
     JOIN account_members m ON m.user_id = u.id
     JOIN accounts a ON a.id = m.account_id
     WHERE u.id = $1 AND a.id = $2`,
    [payload.userId, payload.accountId],
  );

  const row = res.rows[0];
  if (!row) {
    throw new AppError({
      statusCode: 401,
      type: 'authentication_error',
      code: 'invalid_session',
      message: 'User or account membership no longer exists.',
    });
  }

  if (!row.email_verified_at) {
    throw new AppError({
      statusCode: 403,
      type: 'authorization_error',
      code: 'email_not_verified',
      message: 'Email address must be verified before accessing the dashboard.',
    });
  }

  return {
    userId: row.user_id,
    accountId: row.account_id,
    email: row.email,
    name: row.name,
    role: row.role,
    plan: row.plan,
    accountName: row.account_name,
  };
}

const signupSchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(8).max(128),
  name: z.string().min(1).max(120),
  account_name: z.string().min(1).max(120).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: { pool: Pool; config: AppConfig },
) {
  const { pool, config } = deps;

  app.post('/auth/signup', async (req, reply) => {
    const body = signupSchema.parse(req.body);
    const email = body.email.toLowerCase().trim();
    const accountName = body.account_name?.trim() || `${body.name.trim()}'s Workspace`;

    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    if ((existing.rowCount ?? 0) > 0) {
      throw new AppError({
        statusCode: 409,
        type: 'invalid_request_error',
        code: 'email_already_registered',
        message: 'An account with this email already exists.',
      });
    }

    const passwordHash = await hashPassword(body.password);
    const rawVerifyToken = crypto.randomBytes(24).toString('hex');
    const tokenHash = hashToken(rawVerifyToken, config.sessionSecret);
    const accountId = newId('acc');
    const userId = newId('usr');

    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO accounts (id, name, plan) VALUES ($1, $2, 'sandbox')`,
        [accountId, accountName],
      );
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, verification_token_hash, verification_expires_at)
         VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '24 hours')`,
        [userId, email, passwordHash, body.name.trim(), tokenHash],
      );
      await client.query(
        `INSERT INTO account_members (account_id, user_id, role) VALUES ($1, $2, 'owner')`,
        [accountId, userId],
      );
      await recordAuditLog(client, {
        accountId,
        actorUserId: userId,
        actorEmail: email,
        action: 'account.created',
        targetType: 'account',
        targetId: accountId,
        metadata: { plan: 'sandbox' },
      });
    });

    const verifyUrl = `${config.appBaseUrl}/auth/verify-email?token=${rawVerifyToken}`;
    console.log(`[auth] Email verification link for ${email}: ${verifyUrl}`);

    return reply.status(201).send({
      message: 'Account created. Verify your email using the link printed in the server logs.',
      user: {
        id: userId,
        email,
        name: body.name.trim(),
        email_verified: false,
      },
      account: {
        id: accountId,
        name: accountName,
        plan: 'sandbox',
      },
      // Returned in non-production for seamless local dev & automated tests
      ...(config.nodeEnv !== 'production' ? { verification_url: verifyUrl, verification_token: rawVerifyToken } : {}),
    });
  });

  const handleVerifyToken = async (rawToken: string) => {
    const tokenHash = hashToken(rawToken, config.sessionSecret);
    const res = await pool.query<{ id: string; email: string }>(
      `UPDATE users
       SET email_verified_at = COALESCE(email_verified_at, NOW()),
           verification_token_hash = NULL,
           verification_expires_at = NULL
       WHERE verification_token_hash = $1
         AND (verification_expires_at IS NULL OR verification_expires_at > NOW())
       RETURNING id, email`,
      [tokenHash],
    );

    if ((res.rowCount ?? 0) === 0) {
      throw new AppError({
        statusCode: 400,
        type: 'invalid_request_error',
        code: 'invalid_or_expired_verification_token',
        message: 'Verification link is invalid or has expired.',
      });
    }
    return res.rows[0];
  };

  app.get('/auth/verify-email', async (req, reply) => {
    const query = z.object({ token: z.string().min(10) }).parse(req.query);
    const user = await handleVerifyToken(query.token);

    const acceptsHtml = (req.headers.accept || '').includes('text/html');
    if (acceptsHtml) {
      return reply
        .type('text/html')
        .send(
          `<!doctype html><html><body style="font-family:system-ui;padding:40px;background:#0b0f19;color:#f8fafc">
            <h1>Email Verified</h1>
            <p>Your email <strong>${user.email}</strong> has been verified. You can now log in to the Soundverse Developer Dashboard.</p>
            <p><a href="${config.webBaseUrl}" style="color:#60a5fa">Go to Dashboard</a></p>
          </body></html>`,
        );
    }

    return reply.send({ verified: true, email: user.email });
  });

  app.post('/auth/verify-email', async (req, reply) => {
    const body = z.object({ token: z.string().min(10) }).parse(req.body);
    const user = await handleVerifyToken(body.token);
    return reply.send({ verified: true, email: user.email });
  });

  app.post('/auth/login', async (req, reply) => {
    const body = loginSchema.parse(req.body);
    const email = body.email.toLowerCase().trim();

    const res = await pool.query<{
      user_id: string;
      email: string;
      name: string;
      password_hash: string;
      email_verified_at: Date | null;
      account_id: string;
      account_name: string;
      plan: PlanId;
      role: TeamRole;
    }>(
      `SELECT u.id AS user_id, u.email, u.name, u.password_hash, u.email_verified_at,
              a.id AS account_id, a.name AS account_name, a.plan, m.role
       FROM users u
       JOIN account_members m ON m.user_id = u.id
       JOIN accounts a ON a.id = m.account_id
       WHERE u.email = $1
       ORDER BY m.created_at ASC
       LIMIT 1`,
      [email],
    );

    const row = res.rows[0];
    if (!row || !(await verifyPassword(body.password, row.password_hash))) {
      throw new AppError({
        statusCode: 401,
        type: 'authentication_error',
        code: 'invalid_credentials',
        message: 'Invalid email or password.',
      });
    }

    if (!row.email_verified_at) {
      throw new AppError({
        statusCode: 403,
        type: 'authorization_error',
        code: 'email_not_verified',
        message: 'Please verify your email address before logging in.',
      });
    }

    const token = signSessionToken(
      { userId: row.user_id, accountId: row.account_id, email: row.email },
      config.sessionSecret,
    );

    reply.setCookie(SESSION_COOKIE_NAME, token, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: config.nodeEnv === 'production',
      maxAge: 60 * 60 * 24 * 7,
    });

    return reply.send({
      token: `sv_sess_${token}`,
      user: {
        id: row.user_id,
        email: row.email,
        name: row.name,
        email_verified: true,
      },
      account: {
        id: row.account_id,
        name: row.account_name,
        plan: row.plan,
      },
      role: row.role,
    });
  });

  app.post('/auth/logout', async (_req, reply) => {
    reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    return reply.send({ ok: true });
  });

  app.get('/auth/me', async (req, reply) => {
    const auth = await requireSession(req, pool, config);
    return reply.send({
      user: {
        id: auth.userId,
        email: auth.email,
        name: auth.name,
        email_verified: true,
      },
      account: {
        id: auth.accountId,
        name: auth.accountName,
        plan: auth.plan,
      },
      role: auth.role,
    });
  });
}
