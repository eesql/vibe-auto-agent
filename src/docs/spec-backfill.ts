import fs from "node:fs";
import {
  type E2EAssertion,
  extractSectionBody,
  formatE2EAssertion,
  parseE2EAssertionsSection,
  validateSpecDoc,
} from "./spec-contract.js";

export interface BackfillMeta {
  releaseId: string;
  specPath: string;
  date: string;
  summary: string;
}

function assertionKey(a: E2EAssertion): string {
  return `${a.route}\0${a.action ?? ""}\0${a.expectText}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function appendLinesToSection(
  markdown: string,
  sectionTitle: string,
  newLines: string[],
): string {
  if (newLines.length === 0) {
    return markdown;
  }

  const lines = markdown.split(/\r?\n/);
  const headingRegex = new RegExp(`^##\\s+${escapeRegExp(sectionTitle)}\\s*$`);
  const startIdx = lines.findIndex((line) => headingRegex.test(line));

  if (startIdx === -1) {
    const trimmed = markdown.replace(/\s+$/, "");
    const prefix = trimmed.length > 0 ? `${trimmed}\n\n` : "";
    return `${prefix}## ${sectionTitle}\n${newLines.join("\n")}\n`;
  }

  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) {
      endIdx = i;
      break;
    }
  }

  let insertAt = endIdx;
  while (insertAt > startIdx + 1 && lines[insertAt - 1].trim() === "") {
    insertAt--;
  }

  lines.splice(insertAt, 0, ...newLines);
  const result = lines.join("\n");
  return markdown.endsWith("\n") && !result.endsWith("\n") ? `${result}\n` : result;
}

export function backfillLivingSpec(
  livingSpecMd: string,
  taskSpecMd: string,
  meta: BackfillMeta,
): string {
  const specValidation = validateSpecDoc(taskSpecMd);
  if (!specValidation.valid) {
    throw new Error(`Invalid task spec: ${specValidation.errors.join("; ")}`);
  }

  const checklistBody = extractSectionBody(livingSpecMd, "E2E Regression Checklist") ?? "";
  const existingAssertions = parseE2EAssertionsSection(checklistBody).assertions;
  const seenKeys = new Set(existingAssertions.map(assertionKey));

  const newChecklistLines: string[] = [];
  for (const assertion of specValidation.assertions) {
    const key = assertionKey(assertion);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      newChecklistLines.push(formatE2EAssertion(assertion));
    }
  }

  const changelogBody = extractSectionBody(livingSpecMd, "Changelog") ?? "";
  const releaseRegex = new RegExp(`\\b${escapeRegExp(meta.releaseId)}\\b`);
  const newChangelogLines = releaseRegex.test(changelogBody)
    ? []
    : [`- ${meta.date} (${meta.releaseId}): ${meta.summary} ([spec](${meta.specPath}))`];

  if (newChecklistLines.length === 0 && newChangelogLines.length === 0) {
    return livingSpecMd;
  }

  let updated = appendLinesToSection(
    livingSpecMd,
    "E2E Regression Checklist",
    newChecklistLines,
  );
  updated = appendLinesToSection(updated, "Changelog", newChangelogLines);
  return updated;
}

export function backfillLivingSpecFile(
  livingSpecPath: string,
  taskSpecPath: string,
  meta: BackfillMeta,
): string {
  const livingSpecMd = fs.existsSync(livingSpecPath)
    ? fs.readFileSync(livingSpecPath, "utf8")
    : "# Living Spec\n\n## E2E Regression Checklist\n\n## Changelog\n";
  const taskSpecMd = fs.readFileSync(taskSpecPath, "utf8");
  const updated = backfillLivingSpec(livingSpecMd, taskSpecMd, meta);
  if (updated !== livingSpecMd) {
    fs.writeFileSync(livingSpecPath, updated, "utf8");
  }
  return updated;
}
