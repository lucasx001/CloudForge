export type {
  DiscoveryOptions,
  FileToolHookParams,
  FileToolHookResult,
  FileToolKind,
  InstructionKind,
  LoadedSkillResult,
  NestedInstructionEntry,
  PathScopedRuleEntry,
  RepoContextAdapter,
  RepoContextIndex,
  RepoContextSummary,
  RepoDiscoveryResult,
  RepoExecResult,
  RepoSkillMeta,
  RootInstructionDoc,
  RootInstructionMeta,
  SkillSource,
} from "./types";

export {
  basenamePosix,
  dirnamePosix,
  isInstructionOrSkillPath,
  joinPosix,
  normalizeRepoRelPath,
  resolvePathInsideDir,
  resolveRelativeFromFile,
  shellQuotePosix,
} from "./path-utils";

export {
  matchRepoGlob,
  normalizeGlobList,
  parseMarkdownFrontmatter,
} from "./frontmatter";
export type { ParsedFrontmatter } from "./frontmatter";

export { DEFAULT_PRUNE_DIRS, discoverRepoContext } from "./discovery";

export {
  detectDirectContextFileRead,
  extractExplicitSkillMentions,
  matchNestedInstructionsForPath,
  matchPathScopedRulesForPath,
  matchRelevantSkillsForPath,
} from "./matcher";
export type { MatchedSkillResult } from "./matcher";

export { loadSkillDocument, resolveSkillByQuery } from "./skill-loader";
export type { LoadSkillOptions } from "./skill-loader";

export {
  buildRepoContextSummary,
  formatInitialRepoContextMessage,
  formatRehydratedRepoContextMessage,
  formatSubagentRepoContextBrief,
  REPO_CONTEXT_REMINDER_CLOSE,
  REPO_CONTEXT_REMINDER_OPEN,
  stripRepoContextReminders,
  wrapRepoContextReminder,
} from "./prompt-formatter";
export type {
  RehydratedRepoContextParams,
  SubagentBriefParams,
} from "./prompt-formatter";

export { applyFileToolRepoContext } from "./runtime-hook";
