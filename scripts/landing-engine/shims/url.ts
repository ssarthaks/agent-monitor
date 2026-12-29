/** node:url's fileURLToPath for POSIX paths. */
export function fileURLToPath(url: URL): string {
  if (url.protocol !== "file:") throw new TypeError("The URL must be of scheme file");
  if (url.hostname) throw new TypeError("File URL host must be empty");
  if (/%2f/i.test(url.pathname)) throw new TypeError("File URL path must not include encoded / characters");
  return decodeURIComponent(url.pathname);
}
