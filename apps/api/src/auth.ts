import { randomBytes } from "node:crypto";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { config } from "./config.js";
import { badRequest, unauthorized } from "./errors.js";

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  emailVerified: boolean;
  phone: string | null;
  revolut: string | null;
  paypal: string | null;
  pinnedGroupIds: string[];
  autoConfirmPayments: boolean;
}

export function signToken(user: AuthUser): string {
  return jwt.sign({ sub: user.id }, config.jwtSecret, {
    expiresIn: config.jwtExpiresIn as jwt.SignOptions["expiresIn"],
  });
}

export function verifyToken(token: string): { sub: string } {
  try {
    return jwt.verify(token, config.jwtSecret) as { sub: string };
  } catch {
    throw unauthorized("Sesión inválida o expirada");
  }
}

export async function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, 10);
}

export async function verifyPassword(plain: string, hash: string): Promise<boolean> {
  return bcrypt.compare(plain, hash);
}

export function validateGoogleRedirectUri(uri: string): string {
  const allowedOrigin = config.webOrigin.replace(/\/+$/, "");
  const expected = `${allowedOrigin}/auth/google/callback`;
  if (uri === expected) return uri;
  if (process.env.NODE_ENV !== "production") {
    try {
      const parsed = new URL(uri);
      if (
        (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") &&
        parsed.pathname === "/auth/google/callback"
      ) {
        return uri;
      }
    } catch {
      // fall through
    }
  }
  throw badRequest("redirect_uri no permitido");
}

export function signOAuthState(): string {
  return jwt.sign(
    { purpose: "google_oauth", nonce: randomBytes(16).toString("hex") },
    config.jwtSecret,
    { expiresIn: "10m" }
  );
}

export function verifyOAuthState(state: string | undefined): void {
  if (!state) throw unauthorized("Falta el parámetro state de OAuth");
  try {
    const decoded = jwt.verify(state, config.jwtSecret) as { purpose?: string };
    if (decoded.purpose !== "google_oauth") {
      throw unauthorized("Parámetro state de OAuth inválido");
    }
  } catch {
    throw unauthorized("Parámetro state de OAuth inválido o expirado");
  }
}

export interface GoogleProfile {
  sub: string;
  email: string;
  name?: string;
  picture?: string;
}

export async function exchangeGoogleCode(code: string, redirectUri: string): Promise<GoogleProfile> {
  if (!config.googleClientId || !config.googleClientSecret) {
    throw unauthorized("Google OAuth no está configurado en el servidor");
  }
  const safeRedirect = validateGoogleRedirectUri(redirectUri);
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: config.googleClientId,
      client_secret: config.googleClientSecret,
      redirect_uri: safeRedirect,
      grant_type: "authorization_code",
    }),
  });
  if (!tokenRes.ok) {
    throw unauthorized("No se pudo intercambiar el código de Google");
  }
  const tokens = (await tokenRes.json()) as { id_token?: string };
  if (!tokens.id_token) {
    throw unauthorized("Google no devolvió un id_token");
  }
  const payload = decodeJwtPayload(tokens.id_token);
  if (!payload?.email || !payload.sub) {
    throw unauthorized("Perfil de Google inválido");
  }
  if (payload.aud !== config.googleClientId) {
    throw unauthorized("Token de Google no válido para esta aplicación");
  }
  if (payload.iss !== "https://accounts.google.com" && payload.iss !== "accounts.google.com") {
    throw unauthorized("Emisor de Google inválido");
  }
  if (payload.email_verified !== true) {
    throw unauthorized("Tu cuenta de Google debe tener el email verificado");
  }
  return {
    sub: String(payload.sub),
    email: String(payload.email),
    name: typeof payload.name === "string" ? payload.name : undefined,
    picture: typeof payload.picture === "string" ? payload.picture : undefined,
  };
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf-8"));
  } catch {
    return null;
  }
}

export function googleAuthUrl(redirectUri: string): string {
  const safeRedirect = validateGoogleRedirectUri(redirectUri);
  const params = new URLSearchParams({
    client_id: config.googleClientId,
    redirect_uri: safeRedirect,
    response_type: "code",
    scope: "openid email profile",
    access_type: "online",
    state: signOAuthState(),
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}
