/** The parts of node:path (POSIX) that the engine uses. */
import { WORKSPACE } from "./place.js";

function clean(path: string, absolute: boolean): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") out.push(part);
    else if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
    else if (!absolute) out.push("..");
  }
  return out.join("/");
}

export const isAbsolute = (path: string) => path.startsWith("/");

export function resolve(...paths: string[]): string {
  let resolved = "";
  for (let i = paths.length - 1; i >= 0 && !isAbsolute(resolved); i--) {
    if (paths[i]) resolved = resolved ? `${paths[i]}/${resolved}` : paths[i];
  }
  if (!isAbsolute(resolved)) resolved = `${WORKSPACE}/${resolved}`;
  return `/${clean(resolved, true)}`;
}

export function relative(from: string, to: string): string {
  const a = resolve(from).split("/").filter(Boolean);
  const b = resolve(to).split("/").filter(Boolean);
  let shared = 0;
  while (shared < a.length && shared < b.length && a[shared] === b[shared]) shared++;
  return [...a.slice(shared).map(() => ".."), ...b.slice(shared)].join("/");
}

export function join(...paths: string[]): string {
  const joined = paths.filter(Boolean).join("/");
  if (!joined) return ".";
  const absolute = isAbsolute(joined);
  return (absolute ? "/" : "") + clean(joined, absolute) || ".";
}

export const basename = (path: string) => path.replace(/\/+$/, "").split("/").pop() ?? "";

export function dirname(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const cut = trimmed.lastIndexOf("/");
  if (cut < 0) return trimmed ? "." : "/";
  return trimmed.slice(0, cut) || "/";
}

export default { basename, dirname, isAbsolute, join, relative, resolve };
