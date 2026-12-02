import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

export class WorkspacePolicyError extends Error {
  readonly code = "WORKSPACE_NOT_ALLOWED";

  constructor(message: string) {
    super(message);
    this.name = "WorkspacePolicyError";
  }
}

export class WorkspacePolicy {
  readonly roots: readonly string[];

  private constructor(roots: readonly string[]) {
    this.roots = roots;
  }

  static async create(configuredRoots: readonly string[]): Promise<WorkspacePolicy> {
    if (configuredRoots.length === 0) {
      throw new WorkspacePolicyError(
        "At least one allowed workspace root is required.",
      );
    }

    const canonicalRoots: string[] = [];
    for (const configuredRoot of configuredRoots) {
      const canonicalRoot = await realpath(resolve(configuredRoot)).catch(
        (error: unknown) => {
          throw new WorkspacePolicyError(
            `Allowed root does not resolve: ${configuredRoot} (${errorMessage(error)})`,
          );
        },
      );
      const rootStat = await stat(canonicalRoot);
      if (!rootStat.isDirectory()) {
        throw new WorkspacePolicyError(
          `Allowed root is not a directory: ${canonicalRoot}`,
        );
      }
      canonicalRoots.push(canonicalRoot);
    }

    return new WorkspacePolicy([...new Set(canonicalRoots)]);
  }

  async resolveAllowed(candidate: string): Promise<string> {
    if (candidate.trim() === "") {
      throw new WorkspacePolicyError("Workspace path cannot be empty.");
    }
    if (!isAbsolute(candidate)) {
      throw new WorkspacePolicyError(
        `Workspace path must be absolute: ${candidate}`,
      );
    }

    const canonicalPath = await realpath(resolve(candidate)).catch(
      (error: unknown) => {
        throw new WorkspacePolicyError(
          `Workspace does not resolve: ${candidate} (${errorMessage(error)})`,
        );
      },
    );
    const candidateStat = await stat(canonicalPath);
    if (!candidateStat.isDirectory()) {
      throw new WorkspacePolicyError(
        `Workspace is not a directory: ${canonicalPath}`,
      );
    }

    const allowed = this.roots.some((root) => {
      const pathFromRoot = relative(root, canonicalPath);
      return (
        pathFromRoot === "" ||
        (!pathFromRoot.startsWith("..") && !isAbsolute(pathFromRoot))
      );
    });

    if (!allowed) {
      throw new WorkspacePolicyError(
        `Workspace is outside the configured allowlist: ${canonicalPath}`,
      );
    }

    return canonicalPath;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
