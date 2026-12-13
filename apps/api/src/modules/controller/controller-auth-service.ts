import { createHash, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";
import type { ControllerUser } from "@home-ktv/domain";
import type { ControllerAuthRepository } from "./repositories/controller-auth-repository.js";

export const CONTROLLER_AUTH_COOKIE = "ktv_controller_auth";
export const CONTROLLER_AUTH_TTL_MS = 365 * 24 * 60 * 60 * 1000;

const passwordHashIterations = 120_000;
const passwordHashKeyLength = 32;
const passwordHashDigest = "sha256";

export interface FamilyMemberProfile {
  id: string;
  role: string;
  displayName: string;
  avatar: string;
  accent: string;
}

interface InternalFamilyMemberProfile extends FamilyMemberProfile {
  syntheticPhone: string;
  aliases: readonly string[];
}

const FAMILY_MEMBER_PROFILES: readonly InternalFamilyMemberProfile[] = [
  {
    id: "jet",
    role: "爸爸",
    displayName: "Jet",
    avatar: "👨",
    accent: "#38bdf8",
    syntheticPhone: "10000000001",
    aliases: ["jet", "爸爸", "爸爸/jet", "dad"]
  },
  {
    id: "mandy",
    role: "妈妈",
    displayName: "Mandy",
    avatar: "👩",
    accent: "#f472b6",
    syntheticPhone: "10000000002",
    aliases: ["mandy", "妈妈", "妈妈/mandy", "mom"]
  },
  {
    id: "sarah",
    role: "宝贝",
    displayName: "Sarah",
    avatar: "👧",
    accent: "#facc15",
    syntheticPhone: "10000000003",
    aliases: ["sarah", "宝贝", "宝贝/sarah"]
  },
  {
    id: "guest",
    role: "客人",
    displayName: "客人",
    avatar: "🎤",
    accent: "#34d399",
    syntheticPhone: "10000000004",
    aliases: ["guest", "客人"]
  }
];

export interface AuthResult {
  user: ControllerUser;
  token: string;
}

export function listFamilyMemberProfiles(): FamilyMemberProfile[] {
  return FAMILY_MEMBER_PROFILES.map(({ id, role, displayName, avatar, accent }) => ({
    id,
    role,
    displayName,
    avatar,
    accent
  }));
}

export async function familyLoginControllerUser(input: {
  profileId?: unknown;
  displayName?: unknown;
  cookieHeader?: string | undefined;
  repository: ControllerAuthRepository;
  now?: Date | undefined;
}): Promise<AuthResult> {
  const now = input.now ?? new Date();
  const resolved = resolveFamilyIdentity(input.profileId, input.displayName);

  const previousToken = parseControllerAuthCookie(input.cookieHeader);
  if (previousToken) {
    await input.repository.revokeSession({ tokenHash: hashToken(previousToken), now });
  }

  let user: ControllerUser | null = null;
  const existing = await input.repository.findUserByPhone(resolved.phone);
  if (existing) {
    const { passwordHash: _passwordHash, ...publicExisting } = existing;
    user = publicExisting;
  } else {
    user = await input.repository.createUser({
      phone: resolved.phone,
      displayName: resolved.displayName,
      passwordHash: hashPassword(randomBytes(24).toString("base64url")),
      now
    });
  }

  return createControllerAuthSession({ user, repository: input.repository, now });
}

export async function registerControllerUser(input: {
  phone: unknown;
  password: unknown;
  displayName: unknown;
  repository: ControllerAuthRepository;
  now?: Date;
}): Promise<AuthResult> {
  const now = input.now ?? new Date();
  const phone = normalizePhone(input.phone);
  const password = normalizePassword(input.password);
  const displayName = normalizeDisplayName(input.displayName);
  const existing = await input.repository.findUserByPhone(phone);
  if (existing) {
    throw new Error("USER_ALREADY_EXISTS");
  }

  const user = await input.repository.createUser({
    phone,
    displayName,
    passwordHash: hashPassword(password),
    now
  });
  return createControllerAuthSession({ user, repository: input.repository, now });
}

export async function loginControllerUser(input: {
  phone: unknown;
  password: unknown;
  repository: ControllerAuthRepository;
  now?: Date;
}): Promise<AuthResult> {
  const now = input.now ?? new Date();
  const phone = normalizePhone(input.phone);
  const password = normalizePassword(input.password, { enforceLength: false });
  const user = await input.repository.findUserByPhone(phone);
  if (!user || !verifyPassword(password, user.passwordHash)) {
    throw new Error("INVALID_CREDENTIALS");
  }

  return createControllerAuthSession({ user, repository: input.repository, now });
}

export async function restoreControllerAuth(input: {
  cookieHeader: string | undefined;
  repository: ControllerAuthRepository;
  now?: Date;
}): Promise<ControllerUser | null> {
  const token = parseControllerAuthCookie(input.cookieHeader);
  if (!token) {
    return null;
  }
  const now = input.now ?? new Date();
  const tokenHash = hashToken(token);
  const user = await input.repository.findUserByToken({ tokenHash, now });
  if (!user) {
    return null;
  }
  await input.repository.touchSession({ tokenHash, now, lastSeenAt: now });
  return user;
}

export async function updateControllerProfile(input: {
  cookieHeader: string | undefined;
  displayName: unknown;
  repository: ControllerAuthRepository;
  now?: Date;
}): Promise<ControllerUser | null> {
  const now = input.now ?? new Date();
  const user = await restoreControllerAuth({ cookieHeader: input.cookieHeader, repository: input.repository, now });
  if (!user) {
    return null;
  }
  return input.repository.updateDisplayName({
    phone: user.phone,
    displayName: normalizeDisplayName(input.displayName),
    now
  });
}

export async function logoutControllerUser(input: {
  cookieHeader: string | undefined;
  repository: ControllerAuthRepository;
  now?: Date;
}): Promise<void> {
  const token = parseControllerAuthCookie(input.cookieHeader);
  if (!token) {
    return;
  }
  const now = input.now ?? new Date();
  await input.repository.revokeSession({ tokenHash: hashToken(token), now });
}

export function parseControllerAuthCookie(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) {
    return null;
  }
  for (const part of cookieHeader.split(";")) {
    const [rawKey, ...rest] = part.trim().split("=");
    if (rawKey === CONTROLLER_AUTH_COOKIE) {
      return rest.join("=").trim() || null;
    }
  }
  return null;
}

export function serializeControllerAuthCookie(token: string): string {
  return `${CONTROLLER_AUTH_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(CONTROLLER_AUTH_TTL_MS / 1000)}`;
}

export function serializeControllerAuthClearCookie(): string {
  return `${CONTROLLER_AUTH_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function resolveFamilyIdentity(profileId: unknown, rawDisplayName: unknown): { phone: string; displayName: string } {
  if (typeof profileId === "string" && profileId.trim().length > 0) {
    const normalizedId = profileId.trim().toLowerCase();
    const matched = FAMILY_MEMBER_PROFILES.find((item) => item.id === normalizedId);
    if (matched) {
      return { phone: matched.syntheticPhone, displayName: matched.displayName };
    }
  }

  const displayName = normalizeDisplayName(rawDisplayName);
  const lowered = displayName.toLowerCase();
  const matchedByAlias = FAMILY_MEMBER_PROFILES.find(
    (item) => item.id === lowered || item.aliases.includes(lowered)
  );
  if (matchedByAlias) {
    return { phone: matchedByAlias.syntheticPhone, displayName: matchedByAlias.displayName };
  }

  const hexPrefix = createHash("sha256").update(lowered).digest("hex").slice(0, 11);
  const numericSuffix = String(Number.parseInt(hexPrefix, 16)).padStart(14, "0");
  return {
    phone: `19${numericSuffix}`,
    displayName
  };
}

function createControllerAuthSession(input: {
  user: ControllerUser;
  repository: ControllerAuthRepository;
  now: Date;
}): Promise<AuthResult> {
  const token = randomBytes(32).toString("base64url");
  return input.repository
    .createSession({
      phone: input.user.phone,
      tokenHash: hashToken(token),
      expiresAt: new Date(input.now.getTime() + CONTROLLER_AUTH_TTL_MS),
      now: input.now
    })
    .then(() => ({ user: input.user, token }));
}

function normalizePhone(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("INVALID_PHONE");
  }
  const phone = value.trim();
  if (!/^\d{5,20}$/u.test(phone)) {
    throw new Error("INVALID_PHONE");
  }
  return phone;
}

function normalizePassword(value: unknown, options: { enforceLength?: boolean } = {}): string {
  if (typeof value !== "string") {
    throw new Error("INVALID_PASSWORD");
  }
  if ((options.enforceLength ?? true) && value.length < 5) {
    throw new Error("INVALID_PASSWORD");
  }
  return value;
}

function normalizeDisplayName(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("INVALID_DISPLAY_NAME");
  }
  const displayName = value.trim();
  if (displayName.length === 0 || displayName.length > 24) {
    throw new Error("INVALID_DISPLAY_NAME");
  }
  return displayName;
}

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("base64url");
  const hash = pbkdf2Sync(password, salt, passwordHashIterations, passwordHashKeyLength, passwordHashDigest).toString("base64url");
  return `pbkdf2_${passwordHashDigest}$${passwordHashIterations}$${salt}$${hash}`;
}

function verifyPassword(password: string, storedHash: string): boolean {
  const [algorithm, iterationsText, salt, expected] = storedHash.split("$");
  if (algorithm !== `pbkdf2_${passwordHashDigest}` || !iterationsText || !salt || !expected) {
    return false;
  }
  const iterations = Number.parseInt(iterationsText, 10);
  if (!Number.isFinite(iterations) || iterations <= 0) {
    return false;
  }
  const actual = pbkdf2Sync(password, salt, iterations, passwordHashKeyLength, passwordHashDigest);
  const expectedBuffer = Buffer.from(expected, "base64url");
  return actual.length === expectedBuffer.length && timingSafeEqual(actual, expectedBuffer);
}
