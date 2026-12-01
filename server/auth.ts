import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { Db } from "./db.js";
import { audit, getUser, isAssigned } from "./repo.js";

export interface SessionUser {
  id: string;
  name: string;
  role: "student" | "advisor" | "admin";
  institutionId: string;
  studentId: string | null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request { user?: SessionUser; db: Db }
  }
}

const COOKIE = "sid";
const TTL_MS = 8 * 60 * 60 * 1000;

function secret(): string {
  return process.env.SESSION_SECRET || "local-dev-secret-not-for-production";
}

export function signSession(userId: string): string {
  const payload = Buffer.from(JSON.stringify({ uid: userId, exp: Date.now() + TTL_MS })).toString("base64url");
  const sig = crypto.createHmac("sha256", secret()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifySession(token: string | undefined): string | null {
  if (!token) return null;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;
  const expected = crypto.createHmac("sha256", secret()).update(payload).digest("base64url");
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const { uid, exp } = JSON.parse(Buffer.from(payload, "base64url").toString());
    return typeof uid === "string" && exp > Date.now() ? uid : null;
  } catch {
    return null;
  }
}

export function setSessionCookie(res: Response, userId: string) {
  res.cookie(COOKIE, signSession(userId), { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: TTL_MS });
}

export function clearSessionCookie(res: Response) {
  res.clearCookie(COOKIE);
}

/** Resolves the session on every request from the database, so role changes and deactivation apply immediately. */
export async function loadSession(req: Request, _res: Response, next: NextFunction) {
  try {
    const uid = verifySession(req.cookies?.[COOKIE]);
    if (uid) {
      const u = await getUser(req.db, uid);
      if (u && u.active) req.user = { id: u.id, name: u.name, role: u.role, institutionId: u.institution_id, studentId: u.student_id };
    }
    next();
  } catch (e) {
    next(e);
  }
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.user) return res.status(401).json({ error: "Sign in to use personalized advising." });
  next();
}

export function requireRole(...roles: SessionUser["role"][]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) return res.status(401).json({ error: "Sign in required." });
    if (!roles.includes(req.user.role)) return res.status(403).json({ error: "You do not have access to this area." });
    next();
  };
}

/**
 * The single server-side check for student-record access. Students reach only
 * their own record; advisors only students assigned to them in the same
 * institution; administrators manage data and do not read student records.
 */
export async function canAccessStudent(db: Db, user: SessionUser | undefined, studentId: string): Promise<boolean> {
  let allowed = false;
  if (user?.role === "student") allowed = user.studentId === studentId;
  else if (user?.role === "advisor") allowed = await isAssigned(db, user.id, studentId, user.institutionId);
  await audit(db, { institutionId: user?.institutionId, actorId: user?.id ?? "anonymous", action: "student_record.access", target: studentId, allowed });
  return allowed;
}
