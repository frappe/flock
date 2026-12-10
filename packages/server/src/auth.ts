export class AuthError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
export interface Grant {
  v: 1;
  iss: "flock-local";
  aud: "flock-participant";
  project: string;
  room: string;
  subject: string;
  connection: string;
  session: string;
  endpoint: string;
  actions: string[];
  role?: "host"|"cohost"|"member"|"guest";
  display_name?: string;
  role_policy?: boolean;
  e2ee_required?: boolean;
  caption_title?: string;
  turn_allocated?: boolean;
  incarnation: number;
  jti: string;
  exp: number;
}
export function assertName(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(value))
    throw new AuthError(
      "invalid_request",
      "Expected a 1–80 character resource identity",
    );
}
export function scope(
  g: Pick<Grant, "project" | "room">,
  project: unknown,
  room: unknown,
) {
  if (g.project !== project || g.room !== room)
    throw new AuthError(
      "scope_mismatch",
      "Grant does not authorize this project/room",
    );
}
