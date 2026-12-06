/** Shared API credentials for server tests (not a real secret). */
export const TEST_API_TOKEN = "test-api-token-0123456789abcdefghij";

export function bearer(headers: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${TEST_API_TOKEN}`, ...headers };
}

/** fetch() with the test API token attached. */
export function authFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    ...init,
    headers: bearer((init.headers as Record<string, string> | undefined) ?? {}),
  });
}
