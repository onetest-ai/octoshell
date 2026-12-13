// The ONE reader of AGENTS.md's `## Test lanes` declaration on the pack side (mission M5 AC7).
// doctor.js imports it. The SessionStart primer (hooks/primer.mjs) runs on its own, without the
// scripts folder, so it carries a twin of `parseTestLanes`; the extension's
// test/octobots-primer.test.ts drives every case of test/fixtures/lanes-cases.json through both and
// asserts the same verdict. No dependency outside scripts/ on purpose.
//
// The declaration, in the form octobots-doctor proposes:
//
//   ## Test lanes
//
//   - fast: `pnpm --filter <pkg> test`
//   - coverage: `pnpm coverage`
//
// The rules:
//   - The section starts at a column-0 `## Test lanes` line (any case, trailing blanks allowed; not
//     `###`, not indented, not `## Test lanes:`) and ends at the next column-0 `# ` or `## ` line,
//     or the end of the file. A heading inside a fenced code block is not a heading; fences.mjs holds
//     the fence rule (the primer's twin repeats it).
//   - Inside the section a declaration is a line `fast: <command>` or `coverage: <command>`: key in
//     any case, optional list marker (`-`, `*`, `+`) and leading blanks, optional bold around the
//     key (`**fast:**`, `**fast**:`), blanks allowed before the colon. A `<command>` is the rest of
//     the line, unwrapped when all of it is one code span (`commandOf`), and must not be empty. A
//     declaration inside a fenced block in the section counts. The first non-empty one per key wins.
//   - The lanes are declared when the section holds both.

import { scanFences } from "./fences.mjs";

const HEADING = /^##[ \t]+Test lanes[ \t]*$/i;
const LEVEL_1_2 = /^#{1,2}[ \t]/;
const DECLARATION = /^[ \t]*(?:[-*+][ \t]+)?(?:\*\*|__)?(fast|coverage)(?:\*\*|__)?[ \t]*:(?:\*\*|__)?[ \t]*(.*)$/i;

/**
 * The command of a declaration's value: the inside of a code span that covers the whole value, else the
 * value. An odd number of backticks is a typo, so stray ones at the ends go; an even number belongs to
 * the command (`test -n \`cmd\``). Empty when only blanks and backticks are left.
 */
function commandOf(value) {
  const v = value.trim();
  if (/^[\s`]*$/.test(v)) return "";
  const span = /^(`+)([^`].*?)\1$/.exec(v);
  if (span && !(span[2].match(/`+/g) ?? []).includes(span[1])) return span[2].trim();
  return (v.match(/`/g) ?? []).length % 2 ? v.replace(/^[\s`]+|[\s`]+$/g, "") : v;
}

/** `{section, fast, coverage}`: whether the section exists, and each lane's command or null. */
export function parseTestLanes(text) {
  const result = { section: false, fast: null, coverage: null };
  let inSection = false;
  for (const { line, where } of scanFences(text).lines) {
    if (where === "outside") {
      if (inSection && LEVEL_1_2.test(line)) inSection = false;
      if (HEADING.test(line)) { inSection = true; result.section = true; continue; }
    }
    if (!inSection || where === "fence") continue;
    const m = DECLARATION.exec(line);
    if (!m) continue;
    const command = commandOf(m[2]);
    const key = m[1].toLowerCase();
    if (command !== "" && result[key] === null) result[key] = command;
  }
  return result;
}

// A line meant as the section's heading: any level, indented, quoted, numbered or bold, with odd blanks
// (`\s` covers a byte-order mark and a non-breaking space). Group 1 is the text after it.
const HEADING_LIKE = /^[\s>]*#{1,6}[\s*_]*(?:\d+[.)])*\d*[\s*_]*Test\s+lanes\b(.*)$/i;
const UNDERLINED = /^\s*Test\s+lanes\s*:?\s*$/i;

/** The first line meant as the heading, or null. One with more words counts only beside a coverage declaration. */
function headingLike(lines) {
  const declares = lines.some((l) => DECLARATION.exec(l)?.[1].toLowerCase() === "coverage");
  return lines.find((l, i) => {
    const m = HEADING_LIKE.exec(l);
    if (m) return declares || /^[\s:*_#]*$/.test(m[1]);
    return UNDERLINED.test(l) && /^\s*(?:=+|-+)\s*$/.test(lines[i + 1] ?? "");
  }) ?? null;
}
const PLACEHOLDER = /<[A-Za-z][\w-]*>/;

/**
 * The coverage command the mission gate runs: `{ command, problem }`. `command` is null when there is
 * none to run; `problem` then says why although AGENTS.md declares the lanes, and is null when it
 * declares none. The raw lines are searched for a heading too: one the parser does not see (inside a
 * code block that never closed, or at another level) is still a declaration, and skipping it quietly
 * would pass a mission whose coverage lane fails.
 */
export function coverageLane(text) {
  const lanes = parseTestLanes(text);
  const placeholder = PLACEHOLDER.exec(lanes.coverage ?? "")?.[0];
  if (placeholder) {
    return { command: null, problem: `the coverage command holds the placeholder ${placeholder}; write the real command, or if it is part of the command, put the command in a script or make target` };
  }
  if (lanes.coverage !== null) return { command: lanes.coverage, problem: null };
  if (lanes.section) return { command: null, problem: "the section has no `coverage: <command>` line" };
  const lines = String(text ?? "").split(/\r?\n/);
  const head = headingLike(lines);
  if (head === null) return { command: null, problem: null };
  return {
    command: null,
    problem: lines.some((l) => HEADING.test(l))
      ? "its heading is inside a code block; check that every code block above it is closed"
      : `"${head.trim()}" is not a plain \`## Test lanes\` heading; write exactly that on a line of its own, with ordinary spaces and no byte-order mark before it`,
  };
}
