/** Base URL of the Express API, as seen from the browser. Baked in at build time. */
export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

/**
 * fetch wrapper for the API: always sends the session cookie and the
 * X-Requested-With header the API requires on state-changing requests (CSRF defence).
 */
export function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("X-Requested-With", "fetch");
  return fetch(`${API_URL}${path}`, { ...init, headers, credentials: "include" });
}
