// The ONE fenced-code-block rule of the pack's scripts: completion-guard.mjs reads mission notes with
// it, lanes.mjs reads AGENTS.md with it. The SessionStart primer (hooks/primer.mjs) runs without the
// scripts folder, so it carries a twin; test/fixtures/lanes-cases.json in the extension drives both.
// Dependency-free, nothing runs on import.
//
//   - An opener is three or more backticks or tildes, indented at most 3 spaces, optionally after one
//     or more list markers (`-`, `*`, `+`, `1.`, `1)`). A backtick opener has no other backtick later on
//     its line, so a line that starts with inline code ("```npm test``` fails") opens nothing.
//   - A closer is the same character, at least as long as the opener, with only blanks after it. It is
//     indented at most 3 spaces, or by any amount when the opener followed a list marker.
//   - A fence that never closes runs to the end of the text.

const OPENER = /^ {0,3}((?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)(?:(`{3,})[^`]*$|(~{3,}))/;
const CLOSER = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/;

/**
 * `text` line by line: `lines` is `[{ line, where }]`, `where` being `"outside"` a fence, `"inside"` one,
 * or `"fence"` for an opening or closing line. `open` is the run of fence characters of a fence still
 * open at the end of the text, else null.
 */
export function scanFences(text) {
  const lines = [];
  let open = null; // { run, inList }
  // `\r$`: a final CR with no LF after it is a line ending too, not text after a closer.
  for (const line of String(text ?? "").split(/\r?\n|\r$/)) {
    if (open) {
      const m = CLOSER.exec(line);
      const closes = m !== null && m[2][0] === open.run[0] && m[2].length >= open.run.length && (open.inList || /^ {0,3}$/.test(m[1]));
      lines.push({ line, where: closes ? "fence" : "inside" });
      if (closes) open = null;
      continue;
    }
    const m = OPENER.exec(line);
    if (m) open = { run: m[2] ?? m[3], inList: m[1] !== "" };
    lines.push({ line, where: m ? "fence" : "outside" });
  }
  return { lines, open: open?.run ?? null };
}
