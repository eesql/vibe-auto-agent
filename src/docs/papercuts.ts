import fs from "node:fs/promises";
import path from "node:path";
import { redactSecrets } from "../security/secret-redactor.js";

export interface PapercutEntry {
  taskId: string;
  area: string;
  summary: string;
  suggestion: string;
  recordedAt?: string;
}

/**
 * Append-only writer for `docs/papercuts.md` (knowledge read/write separation).
 * Never auto-edits `AGENTS.md` or `skills/*\/SKILL.md`.
 */
export async function appendPapercut(
  repoDir: string,
  entry: PapercutEntry,
): Promise<string> {
  const papercutPath = path.join(repoDir, "docs", "papercuts.md");
  await fs.mkdir(path.dirname(papercutPath), { recursive: true });

  let exists = false;
  try {
    await fs.access(papercutPath);
    exists = true;
  } catch {
    exists = false;
  }

  const timestamp = entry.recordedAt ?? new Date().toISOString();
  const safeArea = redactSecrets(entry.area).replace(/\r?\n/g, " ");
  const safeSummary = redactSecrets(entry.summary).replace(/\r?\n/g, " ");
  const safeSuggestion = redactSecrets(entry.suggestion).replace(/\r?\n/g, " ");

  const line = `- [${timestamp}] (${entry.taskId} · ${safeArea}) ${safeSummary} — 建议：${safeSuggestion}\n`;
  if (!exists) {
    await fs.writeFile(
      papercutPath,
      `# Papercuts\n\n> 只追加记录，由 Owner 定期审阅后合入 Skills 或 AGENTS.md。\n\n${line}`,
      "utf8",
    );
  } else {
    await fs.appendFile(papercutPath, line, "utf8");
  }

  return papercutPath;
}
