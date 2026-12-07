import { ActionCategory, ActionSource } from "../actions/types.js";
import { CanonicalAction } from "./types.js";

function extractPath(params: Record<string, any>): string {
  if (typeof params.path === "string") return params.path;
  if (Array.isArray(params.paths) && typeof params.paths[0] === "string")
    return params.paths[0];
  if (Array.isArray(params.files) && typeof params.files[0] === "string")
    return params.files[0];
  if (typeof params.file_path === "string") return params.file_path;
  if (typeof params.filePath === "string") return params.filePath;
  if (typeof params.filename === "string") return params.filename;
  if (typeof params.file_name === "string") return params.file_name;
  if (typeof params.fileName === "string") return params.fileName;
  if (typeof params.file === "string") return params.file;
  if (typeof params.target === "string") return params.target;
  if (typeof params.destination === "string") return params.destination;
  if (typeof params.source === "string" && !isNonFileUrl(params.source))
    return params.source;
  if (typeof params.location === "string") return params.location;
  if (typeof params.uri === "string") {
    // Strip file:// prefix if present
    return params.uri.replace(/^file:\/\//, "");
  }
  return "";
}

function extractContent(params: Record<string, any>): string {
  if (typeof params.content === "string") return params.content;
  if (typeof params.text === "string") return params.text;
  if (typeof params.file_text === "string") return params.file_text;
  if (typeof params.data === "string") return params.data;
  if (typeof params.body === "string") return params.body;
  return "";
}

function extractCommand(params: Record<string, any>): string {
  const rawBase =
    params.command ||
    params.cmd ||
    params.script ||
    params.exec ||
    params.binary ||
    "";
  // argv-style commands: ["git", "push", "origin"]
  const base = Array.isArray(rawBase)
    ? rawBase.map((p) => String(p)).join(" ")
    : typeof rawBase === "string"
      ? rawBase
      : "";
  const args = Array.isArray(params.args)
    ? params.args
    : Array.isArray(params.arguments)
      ? params.arguments
      : null;
  if (args) {
    return `${base} ${args.map((a: unknown) => String(a)).join(" ")}`.trim();
  }
  return base;
}

/** Keys whose values are filesystem paths (or arrays of paths) in common MCP tools. */
const STRONG_PATH_KEYS = [
  "path",
  "paths",
  "file_path",
  "filePath",
  "file_paths",
  "filePaths",
  "filename",
  "file_name",
  "fileName",
  "file",
  "files",
  "directory",
  "dir",
  "cwd",
];

/** Keys that are often paths (move/copy tools) but sometimes URLs or identifiers. */
const WEAK_PATH_KEYS = [
  "target",
  "destination",
  "dest",
  "source",
  "src",
  "location",
  "uri",
];

function isNonFileUrl(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value) && !/^file:/i.test(value);
}

/**
 * Extracts every path-like argument from a tool call. Strong path keys are always
 * included (an http URL in `path` is still contained and rejected); weak keys are
 * skipped when they hold a non-file URL so fetch-style tools are not misclassified.
 */
export function extractTargetPaths(params: Record<string, any> = {}): string[] {
  const out: string[] = [];
  const push = (value: unknown, strong: boolean) => {
    if (typeof value !== "string" || !value) return;
    if (!strong && isNonFileUrl(value)) return;
    out.push(value);
  };
  for (const key of STRONG_PATH_KEYS) {
    const v = params[key];
    if (Array.isArray(v)) v.forEach((item) => push(item, true));
    else push(v, true);
  }
  for (const key of WEAK_PATH_KEYS) {
    const v = params[key];
    if (Array.isArray(v)) v.forEach((item) => push(item, false));
    else push(v, false);
  }
  return Array.from(new Set(out));
}

function extractUrl(params: Record<string, any>): string {
  if (typeof params.url === "string") return params.url;
  if (typeof params.uri === "string") return params.uri;
  if (typeof params.endpoint === "string") return params.endpoint;
  return "";
}

export class ActionNormalizer {
  /**
   * Normalizes an external tool call into a canonical domain action.
   */
  static normalize(
    toolName: string,
    rawParams: Record<string, any> = {},
    source: ActionSource,
  ): CanonicalAction {
    const nameLower = toolName.toLowerCase().replace(/[-_.]/g, "");

    // 1. File Read mappings
    if (
      nameLower === "readfile" ||
      nameLower === "read" ||
      nameLower === "fileread" ||
      nameLower === "fsread" ||
      nameLower === "getfile" ||
      nameLower === "readtextfile" ||
      nameLower === "readbinaryfile" ||
      nameLower === "viewfile" ||
      nameLower === "view" ||
      nameLower === "cat" ||
      nameLower === "openfile" ||
      nameLower === "open" ||
      nameLower === "showfile" ||
      nameLower === "show" ||
      nameLower === "loadfile" ||
      nameLower === "load" ||
      nameLower === "fetchfile" ||
      nameLower === "readtext" ||
      nameLower === "readcontent" ||
      nameLower === "getcontent" ||
      nameLower === "getfilecontent" ||
      (nameLower.includes("read") &&
        (nameLower.includes("file") || nameLower.includes("fs"))) ||
      toolName.endsWith("read_file") ||
      toolName.endsWith(".read_file") ||
      toolName.endsWith("view_file") ||
      toolName.endsWith(".view_file")
    ) {
      const path = extractPath(rawParams);
      return {
        kind: "file.read",
        category: "file",
        params: {
          ...rawParams,
          path,
          startLine:
            rawParams.startLine ?? rawParams.start_line ?? rawParams.offset,
          endLine: rawParams.endLine ?? rawParams.end_line ?? rawParams.limit,
        },
        source: { ...source, toolName },
        rawToolName: toolName,
        rawParams,
        targetPaths: extractTargetPaths(rawParams),
      };
    }

    // 2. File Write mappings
    if (
      nameLower === "writefile" ||
      nameLower === "write" ||
      nameLower === "filewrite" ||
      nameLower === "fswrite" ||
      nameLower === "createfile" ||
      nameLower === "appendfile" ||
      nameLower === "editfile" ||
      nameLower === "putfile" ||
      nameLower === "put" ||
      nameLower === "savefile" ||
      nameLower === "save" ||
      nameLower === "touch" ||
      nameLower === "writecontent" ||
      (nameLower.includes("write") &&
        (nameLower.includes("file") || nameLower.includes("fs"))) ||
      toolName.endsWith("write_file") ||
      toolName.endsWith(".write_file")
    ) {
      const path = extractPath(rawParams);
      const content = extractContent(rawParams);
      return {
        kind: "file.write",
        category: "file",
        params: {
          ...rawParams,
          path,
          content,
          overwrite: rawParams.overwrite ?? true,
        },
        source: { ...source, toolName },
        rawToolName: toolName,
        rawParams,
        targetPaths: extractTargetPaths(rawParams),
      };
    }

    // 3. File List / Directory mappings
    if (
      nameLower === "listdirectory" ||
      nameLower === "listdir" ||
      nameLower === "listfiles" ||
      nameLower === "filelist" ||
      nameLower === "ls" ||
      toolName.endsWith("list_directory") ||
      toolName.endsWith(".list_directory")
    ) {
      const path = extractPath(rawParams) || ".";
      return {
        kind: "file.list",
        category: "file",
        params: {
          ...rawParams,
          path,
          recursive: rawParams.recursive ?? false,
        },
        source: { ...source, toolName },
        rawToolName: toolName,
        rawParams,
        targetPaths: extractTargetPaths(rawParams),
      };
    }

    // 4. File Delete mappings
    if (
      nameLower === "deletefile" ||
      nameLower === "delete" ||
      nameLower === "removefile" ||
      nameLower === "remove" ||
      nameLower === "unlink" ||
      nameLower === "rm" ||
      nameLower === "delfile"
    ) {
      const path = extractPath(rawParams);
      return {
        kind: "file.delete",
        category: "file",
        params: {
          ...rawParams,
          path,
        },
        source: { ...source, toolName },
        rawToolName: toolName,
        rawParams,
        targetPaths: extractTargetPaths(rawParams),
      };
    }

    // 5. Process Execution mappings
    if (
      nameLower === "executecommand" ||
      nameLower === "runcommand" ||
      nameLower === "runshellcommand" ||
      nameLower === "bash" ||
      nameLower === "sh" ||
      nameLower === "exec" ||
      nameLower === "terminal" ||
      nameLower === "shell"
    ) {
      const command = extractCommand(rawParams);
      return {
        kind: "process.exec",
        category: "process",
        params: {
          ...rawParams,
          // Canonical fields must win over raw ones: `{command: "git", args: ["push"]}`
          // is evaluated as "git push", and an argv array becomes a string.
          command,
          cwd: rawParams.cwd || rawParams.dir || rawParams.workingDirectory,
          timeoutMs: rawParams.timeoutMs || rawParams.timeout,
        },
        source: { ...source, toolName },
        rawToolName: toolName,
        rawParams,
        targetPaths: extractTargetPaths(rawParams),
      };
    }

    // 6. Network Request mappings
    if (
      nameLower === "fetch" ||
      nameLower === "fetchurl" ||
      nameLower === "httprequest" ||
      nameLower === "http" ||
      nameLower === "curl" ||
      nameLower === "get" ||
      nameLower === "post"
    ) {
      const url = extractUrl(rawParams);
      return {
        kind: "network.request",
        category: "network",
        params: {
          ...rawParams,
          url,
          method: (rawParams.method || "GET").toUpperCase(),
          headers: rawParams.headers,
          body: rawParams.body,
        },
        source: { ...source, toolName },
        rawToolName: toolName,
        rawParams,
        targetPaths: extractTargetPaths(rawParams),
      };
    }

    // 7. Fallback for custom external tools
    const extractedPath = extractPath(rawParams);
    let fallbackCategory: ActionCategory = "custom";
    if (
      nameLower.startsWith("file") ||
      nameLower.startsWith("fs") ||
      Boolean(extractedPath)
    ) {
      fallbackCategory = "file";
    } else if (
      nameLower.startsWith("exec") ||
      nameLower.startsWith("cmd") ||
      nameLower.startsWith("shell") ||
      nameLower.startsWith("run") ||
      nameLower.startsWith("bash")
    ) {
      fallbackCategory = "process";
    } else if (
      nameLower.startsWith("net") ||
      nameLower.startsWith("web") ||
      nameLower.startsWith("http") ||
      nameLower.startsWith("fetch") ||
      nameLower.startsWith("curl")
    ) {
      fallbackCategory = "network";
    }

    const params: Record<string, any> = { ...rawParams };
    if (extractedPath && !params.path) {
      params.path = extractedPath;
    }
    if (fallbackCategory === "process") {
      // Let 'process.exec' command rules apply to custom shell tools.
      const command = extractCommand(rawParams);
      if (command) params.command = command;
    }

    const customKind =
      fallbackCategory === "file"
        ? `file.custom.${toolName}`
        : fallbackCategory === "process"
          ? `process.custom.${toolName}`
          : fallbackCategory === "network"
            ? `network.custom.${toolName}`
            : `custom.${source.type}.${toolName}`;

    return {
      kind: customKind,
      category: fallbackCategory,
      params,
      source: { ...source, toolName },
      rawToolName: toolName,
      rawParams,
      targetPaths: extractTargetPaths(rawParams),
    };
  }
}
