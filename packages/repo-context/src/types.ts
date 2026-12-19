export interface RepoExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface RepoContextAdapter {
  rootDir: string;
  readFile(relPath: string): Promise<string | null>;
  fileExists?(relPath: string): Promise<boolean>;
  exec?(cmd: string, options?: { timeoutMs?: number }): Promise<RepoExecResult>;
  walkFiles?(options?: { maxDepth?: number; pruneDirs?: string[] }): Promise<string[]>;
  realPath?(relPath: string): Promise<string | null>;
}

export type SkillSource = "agents" | "claude" | "codex" | "cursor";

export type InstructionKind =
  | "agents"
  | "agents_override"
  | "claude"
  | "claude_local";

export interface RootInstructionMeta {
  path: string;
  kind: InstructionKind;
  charCount: number;
  includedChars: number;
  truncated: boolean;
  importedPaths: string[];
}

export interface RootInstructionDoc extends RootInstructionMeta {
  content: string;
  rawContent: string;
}

export interface NestedInstructionEntry {
  path: string;
  dir: string;
  kind: "agents" | "agents_override" | "claude";
}

export interface PathScopedRuleEntry {
  path: string;
  description?: string;
  globs: string[];
}

export interface RepoSkillMeta {
  name: string;
  description: string;
  skillFile: string;
  skillDir: string;
  source: SkillSource;
  globs: string[];
  userInvocable: boolean;
  disableModelInvocation: boolean;
  realPath?: string;
  supportingDirs: string[];
  supportingFileCount: number;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Compact JSON-serializable index persisted in checkpoints / session state.
 * Intentionally excludes large instruction or skill bodies.
 */
export interface RepoContextIndex {
  version: 1;
  discoveredAt: string;
  rootInstructions: RootInstructionMeta[];
  nestedInstructions: NestedInstructionEntry[];
  pathScopedRules: PathScopedRuleEntry[];
  skills: RepoSkillMeta[];
  skillCatalogTruncated: boolean;
  warnings: string[];
}

export interface RepoDiscoveryResult {
  index: RepoContextIndex;
  rootInstructionDocs: RootInstructionDoc[];
  promptBlock: string;
  subagentDigest: string;
}

/**
 * Compact frontend-safe summary for workbench UI & streaming protocol.
 */
export interface RepoContextSummary {
  rootInstructions: Array<{
    path: string;
    kind: InstructionKind;
    charCount: number;
    truncated: boolean;
    importedPaths: string[];
  }>;
  nestedInstructionCount: number;
  pathScopedRuleCount: number;
  skills: Array<{
    name: string;
    description: string;
    source: SkillSource;
    skillFile: string;
    globs: string[];
    userInvocable: boolean;
  }>;
  loadedSkills: string[];
  appliedNestedPaths: string[];
}

export interface DiscoveryOptions {
  /** Total char budget shared fairly across all root instructions. Default: 32_000. */
  maxRootChars?: number;
  /** Maximum number of skills included in the Level-1 catalog. Default: 40. */
  maxSkills?: number;
  /** Maximum chars per skill description in the Level-1 catalog. Default: 300. */
  maxDescriptionChars?: number;
  /** Maximum total chars for the rendered Level-1 skill catalog. Default: 8_000. */
  maxSkillCatalogChars?: number;
  /** Priority order used when deduplicating skills across source directories. */
  skillSourcePriority?: SkillSource[];
  /** Maximum directory depth for nested instruction scanning. Default: 6. */
  maxNestedDepth?: number;
  /** Maximum recursion depth for `@import` expansion. Default: 5. */
  maxImportDepth?: number;
}

export type LoadedSkillResult =
  | {
      found: true;
      skill: RepoSkillMeta;
      mode: "skill" | "reference";
      path: string;
      content: string;
      truncated: boolean;
      supportingFiles: string[];
    }
  | {
      found: false;
      query: string;
      error: string;
      availableSkills: string[];
    };

export type FileToolKind = "read_file" | "edit_file" | "write_file";

export interface FileToolHookParams {
  adapter: RepoContextAdapter;
  index: RepoContextIndex | null;
  toolName: FileToolKind;
  filePath: string;
  alreadyInjectedPaths?: Iterable<string>;
  loadedSkills?: Iterable<string>;
  hintedSkills?: Iterable<string>;
  /**
   * Optional mutable set used to claim nested/rule paths synchronously BEFORE
   * any `await`, eliminating duplicate injections across concurrent `Promise.all`
   * tool calls.
   */
  claimedPaths?: Set<string>;
  /**
   * Optional mutable set used to claim skills synchronously BEFORE any `await`,
   * eliminating duplicate auto-loads or reminders across concurrent tool calls.
   */
  claimedSkills?: Set<string>;
  /** Max total characters of nested instructions + path-scoped rules injected per call. Default: 10_000. */
  maxInjectedChars?: number;
}

export interface FileToolHookResult {
  reminder: string;
  newlyInjectedPaths: string[];
  newlyLoadedSkills: string[];
  newlyHintedSkills: string[];
  directSkillRead?: string;
  directInstructionRead?: string;
  indexStale: boolean;
}
