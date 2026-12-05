// Values pasted into hosting dashboards often pick up a trailing newline or spaces, which
// silently break things like OAuth client IDs. Trim every variable once, before anything reads it.
for (const [key, value] of Object.entries(process.env)) {
  if (typeof value === "string" && value !== value.trim()) process.env[key] = value.trim();
}

const isProd = process.env.NODE_ENV === "production";

function required(name: string, devFallback?: string): string {
  const value = process.env[name];
  if (value) return value;
  if (!isProd && devFallback !== undefined) return devFallback;
  throw new Error(`Missing required environment variable ${name}. See .env.example.`);
}

export const env = {
  isProd,
  port: Number(process.env.PORT ?? 4000),
  /** Public origin of the Next.js frontend; all browser traffic reaches us through its /api proxy. */
  frontendUrl: (process.env.FRONTEND_URL ?? "http://localhost:3000").replace(/\/$/, ""),
  databaseUrl: required("DATABASE_URL"),
  jwtSecret: required("JWT_SECRET", "pti-dev-only-insecure-secret"),
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID ?? "",
    clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "",
  },
};

/** Build an absolute URL on the frontend, e.g. for redirects after form posts. */
export function frontend(path: string): string {
  return `${env.frontendUrl}${path.startsWith("/") ? path : `/${path}`}`;
}
