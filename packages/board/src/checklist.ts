/**
 * The checklist string an entity's acceptance criteria travel in between the board, the RPC layer and the
 * webview's list editor: one `- [ ] text` line per criterion. A criterion may hold several lines; the
 * ones after the first are indented by two spaces, so no line is lost or read as a criterion of its own.
 * A continuation line that itself looks like a checkbox is escaped with a backslash.
 *
 * Pure and dependency-free: the webview bundles this file through `@octoshell/board/checklist`. The pack's
 * `entity-io.mjs` carries a twin of `parseChecklist` for legacy `.md` files; `criteria-data-loss.test.ts`
 * holds the two together.
 */
export interface ChecklistItem {
  text: string;
  done: boolean;
}

const CHECKBOX = /^\s*-\s*\[([ xX])\]\s*([\s\S]*)$/;
const INDENT = /^(?: {2}|\t)/;
const ESCAPABLE = /^(\s*)(\\*-\s*\[[ xX]\])/;
const ESCAPED = /^(\s*)\\(\\*-\s*\[[ xX]\])/;

/** A line that starts an item, or null. Only `- [ ]` lines do by default. */
export type ItemStart = (line: string) => ChecklistItem | null;
const checkboxStart: ItemStart = (line) => {
  const m = CHECKBOX.exec(line);
  return m ? { text: (m[2] ?? "").trim(), done: (m[1] ?? " ").toLowerCase() === "x" } : null;
};

export function renderChecklist(items: readonly ChecklistItem[]): string {
  return items
    .map(({ text, done }) => {
      const [first = "", ...rest] = text.trim().split(/\r?\n/);
      const more = rest.map((l) => (l.trim() === "" ? "" : `  ${l.replace(ESCAPABLE, "$1\\$2")}`));
      return [`- [${done ? "x" : " "}] ${first}`, ...more].join("\n");
    })
    .join("\n");
}

/** Parse a checklist string. `start` widens what begins an item; an indented other line continues the one above. */
export function parseChecklist(s: string, start: ItemStart = checkboxStart): ChecklistItem[] {
  const out: ChecklistItem[] = [];
  let cur: ChecklistItem | null = null;
  let blanks = 0; // blank lines count only when the same item goes on after them
  for (const line of (s ?? "").split(/\r?\n/)) {
    if (line.trim() === "") {
      blanks++;
      continue;
    }
    if (cur && INDENT.test(line) && !CHECKBOX.test(line)) {
      cur.text += "\n".repeat(blanks + 1) + line.replace(INDENT, "").replace(ESCAPED, "$1$2").trimEnd();
    } else {
      cur = start(line);
      if (cur) out.push(cur);
    }
    blanks = 0;
  }
  return out;
}
