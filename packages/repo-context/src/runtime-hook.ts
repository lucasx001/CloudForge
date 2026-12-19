import {
  detectDirectContextFileRead,
  matchNestedInstructionsForPath,
  matchPathScopedRulesForPath,
  matchRelevantSkillsForPath,
} from "./matcher";
import { isInstructionOrSkillPath, normalizeRepoRelPath } from "./path-utils";
import { wrapRepoContextReminder } from "./prompt-formatter";
import { loadSkillDocument } from "./skill-loader";
import type {
  FileToolHookParams,
  FileToolHookResult,
  RepoSkillMeta,
} from "./types";

const DEFAULT_MAX_INJECTED_CHARS = 10_000;

function truncateSection(content: string, budget: number, path: string): string {
  const trimmed = content.trim();
  if (trimmed.length <= budget) return trimmed;
  if (budget <= 120) {
    return `（文件 ${path} 内容已省略，请使用 read_file 读取）`;
  }
  return `${trimmed.slice(0, budget)}\n\n...（已截断，完整内容请使用 read_file 读取 ${path}）`;
}

/**
 * Runtime hook invoked after `read_file` / `edit_file` / `write_file`.
 *
 * Guarantees:
 * - Synchronous claiming into `claimedPaths` / `claimedSkills` BEFORE any `await`
 *   prevents duplicate injections when multiple tool calls run in parallel via `Promise.all`.
 * - Direct reads of a `SKILL.md` or instruction/rule file close the tracking loop immediately.
 * - Two-stage skill guidance:
 *   - `read_file`: proactive reminder to call `load_skill` before editing.
 *   - `edit_file` / `write_file`: explicit-glob skills auto-load `SKILL.md`; heuristic
 *     skills emit a one-time self-check reminder.
 * - Marks `indexStale: true` when an instruction/rule/skill file is mutated.
 */
export async function applyFileToolRepoContext(
  params: FileToolHookParams,
): Promise<FileToolHookResult> {
  const {
    adapter,
    index,
    toolName,
    filePath,
    alreadyInjectedPaths,
    loadedSkills,
    hintedSkills,
    claimedPaths,
    claimedSkills,
    maxInjectedChars = DEFAULT_MAX_INJECTED_CHARS,
  } = params;

  const empty: FileToolHookResult = {
    reminder: "",
    newlyInjectedPaths: [],
    newlyLoadedSkills: [],
    newlyHintedSkills: [],
    indexStale: false,
  };

  const norm = normalizeRepoRelPath(filePath);
  if (!norm) return empty;

  const indexStale = toolName !== "read_file" && isInstructionOrSkillPath(norm);
  if (!index) {
    return { ...empty, indexStale };
  }

  // Snapshot effective already-seen sets
  const injectedSet = new Set<string>();
  if (alreadyInjectedPaths) {
    for (const p of alreadyInjectedPaths) {
      const n = normalizeRepoRelPath(p);
      if (n) injectedSet.add(n);
    }
  }
  if (claimedPaths) {
    for (const p of claimedPaths) {
      const n = normalizeRepoRelPath(p);
      if (n) injectedSet.add(n);
    }
  }

  const loadedSet = new Set<string>();
  if (loadedSkills) {
    for (const s of loadedSkills) {
      if (s) loadedSet.add(s.toLowerCase());
    }
  }
  const hintedSet = new Set<string>();
  if (hintedSkills) {
    for (const s of hintedSkills) {
      if (s) hintedSet.add(s.toLowerCase());
    }
  }
  if (claimedSkills) {
    for (const s of claimedSkills) {
      if (s) {
        const lower = s.toLowerCase();
        // Track load-claimed skills separately from read-only hints via prefixed keys
        if (lower.startsWith("load:")) {
          loadedSet.add(lower.slice(5));
        } else if (lower.startsWith("hint:")) {
          hintedSet.add(lower.slice(5));
        } else {
          // Legacy/direct caller passing plain skill names in `claimedSkills`:
          // treat as already claimed so parallel calls never double-inject.
          loadedSet.add(lower);
        }
      }
    }
  }

  const newlyInjectedPaths: string[] = [];
  const newlyLoadedSkills: string[] = [];
  const newlyHintedSkills: string[] = [];
  let directSkillRead: string | undefined;
  let directInstructionRead: string | undefined;

  // --- Phase 1: Synchronous direct-read check & claim (BEFORE any await!) ---
  if (toolName === "read_file") {
    const direct = detectDirectContextFileRead(index, norm);
    if (direct.skillName) {
      directSkillRead = direct.skillName;
      const lower = direct.skillName.toLowerCase();
      if (!loadedSet.has(lower)) {
        loadedSet.add(lower);
        newlyLoadedSkills.push(direct.skillName);
      }
      claimedSkills?.add(`load:${lower}`);
    }
    if (direct.instructionPath) {
      directInstructionRead = direct.instructionPath;
      if (!injectedSet.has(direct.instructionPath)) {
        injectedSet.add(direct.instructionPath);
        newlyInjectedPaths.push(direct.instructionPath);
      }
      claimedPaths?.add(direct.instructionPath);
    }
  }

  const nestedToLoad = matchNestedInstructionsForPath(index, norm, injectedSet);
  const rulesToLoad = matchPathScopedRulesForPath(index, norm, injectedSet);

  for (const entry of nestedToLoad) {
    injectedSet.add(entry.path);
    claimedPaths?.add(entry.path);
    newlyInjectedPaths.push(entry.path);
  }
  for (const rule of rulesToLoad) {
    injectedSet.add(rule.path);
    claimedPaths?.add(rule.path);
    newlyInjectedPaths.push(rule.path);
  }

  // Match relevant skills synchronously using current loaded/hinted sets.
  // For `read_file`: skip both loaded and already-hinted skills so hints don't spam.
  // For `edit_file`/`write_file`: explicit-glob skills only skip `loadedSet` so they
  // still auto-load even if a prior `read_file` merely hinted them.
  const matchedSkills = matchRelevantSkillsForPath(index, norm, {
    loadedSkills: loadedSet,
    hintedSkills: toolName === "read_file" ? hintedSet : undefined,
  });

  const skillsToHint: RepoSkillMeta[] = [];
  const skillsToAutoLoad: RepoSkillMeta[] = [];
  const skillsToSelfCheck: RepoSkillMeta[] = [];

  if (toolName === "read_file") {
    for (const m of matchedSkills) {
      const lower = m.skill.name.toLowerCase();
      if (hintedSet.has(lower) || loadedSet.has(lower)) continue;
      hintedSet.add(lower);
      claimedSkills?.add(`hint:${lower}`);
      newlyHintedSkills.push(m.skill.name);
      skillsToHint.push(m.skill);
    }
  } else {
    for (const m of matchedSkills) {
      const lower = m.skill.name.toLowerCase();
      if (m.confidence === "explicit") {
        if (loadedSet.has(lower)) continue;
        loadedSet.add(lower);
        claimedSkills?.add(`load:${lower}`);
        newlyLoadedSkills.push(m.skill.name);
        skillsToAutoLoad.push(m.skill);
      } else {
        if (hintedSet.has(lower) || loadedSet.has(lower)) continue;
        hintedSet.add(lower);
        claimedSkills?.add(`hint:${lower}`);
        newlyHintedSkills.push(m.skill.name);
        skillsToSelfCheck.push(m.skill);
      }
    }
  }

  // --- Phase 2: Async I/O ---
  const sections: string[] = [];
  let remainingChars = maxInjectedChars;

  const docEntries: Array<{ path: string; label: string }> = [
    ...nestedToLoad.map((n) => ({
      path: n.path,
      label: `子目录规范 (${n.dir})`,
    })),
    ...rulesToLoad.map((r) => ({
      path: r.path,
      label: `路径规则 (${r.globs.join(", ")})`,
    })),
  ];

  const docContents = await Promise.all(
    docEntries.map(async (entry) => ({
      ...entry,
      content: await adapter.readFile(entry.path),
    })),
  );

  for (const doc of docContents) {
    if (!doc.content || !doc.content.trim()) continue;
    if (remainingChars <= 0) break;
    const chunk = truncateSection(doc.content, remainingChars, doc.path);
    remainingChars -= chunk.length;
    sections.push(`## 已自动加载 ${doc.label}：\`${doc.path}\`\n\n${chunk}`);
  }

  if (skillsToAutoLoad.length > 0) {
    const loadedResults = await Promise.all(
      skillsToAutoLoad.map((skill) =>
        loadSkillDocument(adapter, index, { name: skill.name }),
      ),
    );
    for (const res of loadedResults) {
      if (!res.found) continue;
      const supportNote =
        res.supportingFiles.length > 0
          ? `\n\n支持文件（可用 \`load_skill({ name: "${res.skill.name}", reference: "..." })\` 按需读取）：\n${res.supportingFiles.slice(0, 20).map((f) => `- \`${f}\``).join("\n")}${res.supportingFiles.length > 20 ? `\n- ...（共 ${res.supportingFiles.length} 个）` : ""}`
          : "";
      sections.push(
        `## 已自动加载匹配 Skill：\`${res.skill.name}\`（来源：\`${res.path}\`）\n\n${res.content}${supportNote}`,
      );
    }
  }

  if (skillsToHint.length > 0) {
    const lines = skillsToHint.map(
      (s) => `- \`${s.name}\`：${s.description}`,
    );
    sections.push(
      `## 相关 Skills 提示（<skill-reminder>）\n在编辑 \`${norm}\` 之前，建议先调用 \`load_skill\` 加载以下相关技能规范：\n${lines.join("\n")}`,
    );
  }

  if (skillsToSelfCheck.length > 0) {
    const lines = skillsToSelfCheck.map(
      (s) => `- \`${s.name}\`：${s.description}`,
    );
    sections.push(
      `## 修改后规范自检提醒（<skill-reminder>）\n你刚刚修改了 \`${norm}\`，以下未加载的 Skill 可能包含相关最佳实践；如涉及对应模式，请调用 \`load_skill\` 检查并确保遵循：\n${lines.join("\n")}`,
    );
  }

  const reminder =
    sections.length > 0 ? wrapRepoContextReminder(sections.join("\n\n---\n\n")) : "";

  return {
    reminder,
    newlyInjectedPaths,
    newlyLoadedSkills,
    newlyHintedSkills,
    ...(directSkillRead ? { directSkillRead } : {}),
    ...(directInstructionRead ? { directInstructionRead } : {}),
    indexStale,
  };
}
