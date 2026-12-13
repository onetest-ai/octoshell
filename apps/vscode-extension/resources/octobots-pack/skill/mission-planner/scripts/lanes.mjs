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
//     the line with surrounding blanks and backticks removed, and must not be empty. A declaration
//     inside a fenced block in the section counts. The first non-empty one per key wins.
//   - The lanes are declared when the section holds both.

import { scanFences } from "./fences.mjs";

const HEADING = /^##[ \t]+Test lanes[ \t]*$/i;
const LEVEL_1_2 = /^#{1,2}[ \t]/;
const DECLARATION = /^[ \t]*(?:[-*+][ \t]+)?(?:\*\*|__)?(fast|coverage)(?:\*\*|__)?[ \t]*:(?:\*\*|__)?[ \t]*(.*)$/i;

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
    const command = m[2].replace(/^[\s`]+|[\s`]+$/g, "");
    const key = m[1].toLowerCase();
    if (command !== "" && result[key] === null) result[key] = command;
  }
  return result;
}
