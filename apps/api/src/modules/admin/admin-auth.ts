import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ApiConfig } from "../../config.js";

export const ADMIN_SESSION_COOKIE = "ktv_admin_session";
export const ADMIN_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

const PUBLIC_ADMIN_AUTH_PATHS = new Set([
  "/admin/auth/status",
  "/admin/auth/login",
  "/admin/auth/logout",
  "/admin/auth/verify"
]);

export function getConfiguredAdminPassword(config: Pick<ApiConfig, "adminPin">): string {
  return (config.adminPin ?? "").trim();
}

export function isAdminAuthRequired(config: Pick<ApiConfig, "adminPin">): boolean {
  return getConfiguredAdminPassword(config).length > 0;
}

export function verifyAdminPassword(
  config: Pick<ApiConfig, "adminPin">,
  provided: string | undefined
): { ok: boolean; authRequired: boolean } {
  const expected = getConfiguredAdminPassword(config);
  if (!expected) {
    return { ok: true, authRequired: false };
  }
  const actual = (provided ?? "").trim();
  if (!actual) {
    return { ok: false, authRequired: true };
  }
  return {
    ok: safeEqual(actual, expected),
    authRequired: true
  };
}

export function createAdminSessionToken(password: string, nowMs = Date.now()): string {
  const expiresAtSec = Math.floor(nowMs / 1000) + ADMIN_SESSION_TTL_SECONDS;
  const payload = `v1.${expiresAtSec}`;
  const sig = signPayload(password, payload);
  return `${payload}.${sig}`;
}

export function verifyAdminSessionToken(password: string, token: string | undefined, nowMs = Date.now()): boolean {
  if (!password || !token) {
    return false;
  }
  const parts = token.trim().split(".");
  if (parts.length !== 3 || parts[0] !== "v1") {
    return false;
  }
  const expSec = Number.parseInt(parts[1] ?? "", 10);
  if (!Number.isFinite(expSec) || expSec <= Math.floor(nowMs / 1000)) {
    return false;
  }
  const expectedSig = signPayload(password, `${parts[0]}.${parts[1]}`);
  return safeEqual(parts[2] ?? "", expectedSig);
}

export function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) {
    return null;
  }
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return part.slice(idx + 1).trim() || null;
    }
  }
  return null;
}

export function serializeAdminSessionCookie(token: string): string {
  return `${ADMIN_SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${ADMIN_SESSION_TTL_SECONDS}`;
}

export function clearAdminSessionCookie(): string {
  return `${ADMIN_SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

export function isAdminRequestAuthorized(config: Pick<ApiConfig, "adminPin">, request: FastifyRequest): boolean {
  const password = getConfiguredAdminPassword(config);
  if (!password) {
    return true;
  }

  // 1. Check X-Admin-Pin header (legacy / CLI / direct pin)
  const headerPin = request.headers["x-admin-pin"];
  if (typeof headerPin === "string" && headerPin.trim()) {
    if (safeEqual(headerPin.trim(), password) || verifyAdminSessionToken(password, headerPin.trim())) {
      return true;
    }
  }

  // 2. Check Authorization: Bearer <token>
  const authHeader = request.headers.authorization;
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
    const bearer = authHeader.slice(7).trim();
    if (verifyAdminSessionToken(password, bearer) || safeEqual(bearer, password)) {
      return true;
    }
  }

  // 3. Check HttpOnly cookie
  const cookieToken = parseCookieValue(request.headers.cookie, ADMIN_SESSION_COOKIE);
  if (cookieToken && verifyAdminSessionToken(password, cookieToken)) {
    return true;
  }

  return false;
}

export async function registerAdminAuth(
  server: FastifyInstance,
  config: Pick<ApiConfig, "adminPin">
): Promise<void> {
  server.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.method === "OPTIONS") {
      return;
    }
    const rawPath = (request.url.split("?")[0] ?? "").trim();
    if (!rawPath.startsWith("/admin/") && rawPath !== "/admin") {
      return;
    }
    if (PUBLIC_ADMIN_AUTH_PATHS.has(rawPath)) {
      return;
    }
    if (!isAdminAuthRequired(config)) {
      return;
    }
    if (isAdminRequestAuthorized(config, request)) {
      return;
    }
    await reply.code(401).send({
      code: "ADMIN_AUTH_REQUIRED",
      message: "Admin password required"
    });
  });

  server.get("/admin/auth/status", async (request, reply) => {
    const authRequired = isAdminAuthRequired(config);
    const authenticated = !authRequired || isAdminRequestAuthorized(config, request);
    await reply.send({ authRequired, authenticated });
  });

  server.post<{ Body: { password?: string; pin?: string } }>("/admin/auth/login", async (request, reply) => {
    const body = request.body ?? {};
    const provided = typeof body.password === "string"
      ? body.password
      : typeof body.pin === "string"
        ? body.pin
        : typeof request.headers["x-admin-pin"] === "string"
          ? request.headers["x-admin-pin"]
          : "";

    const check = verifyAdminPassword(config, provided);
    if (!check.ok) {
      await reply.code(401).send({
        code: "ADMIN_PASSWORD_INVALID",
        message: "管理员密码错误",
        authRequired: check.authRequired
      });
      return;
    }

    if (!check.authRequired) {
      await reply.send({ ok: true, authRequired: false, token: null });
      return;
    }

    const token = createAdminSessionToken(getConfiguredAdminPassword(config));
    reply.header("Set-Cookie", serializeAdminSessionCookie(token));
    await reply.send({ ok: true, authRequired: true, token });
  });

  server.post("/admin/auth/logout", async (_request, reply) => {
    reply.header("Set-Cookie", clearAdminSessionCookie());
    await reply.code(204).send();
  });
}

function signPayload(secret: string, payload: string): string {
  return createHmac("sha256", `home-ktv-admin:${secret}`).update(payload).digest("base64url");
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}
