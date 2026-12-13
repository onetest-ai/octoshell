import { useEffect, useRef, useState } from "react";
import { parseChecklist, renderChecklist } from "@octoshell/board/checklist";

interface Item {
  checked: boolean;
  text: string;
}

// Each unindented line is one criterion; `- [x] …` (or `[x] …`) starts checked, and bullets/numbering are
// stripped. An indented line belongs to the criterion above it, as @octoshell/board renders it.
function parse(value: string): Item[] {
  return parseChecklist(value, (raw) => {
    const line = raw.trim();
    const cb = line.match(/^[-*]?\s*\[([ xX])\]\s*([\s\S]*)$/);
    if (cb) return { done: (cb[1] ?? " ").toLowerCase() === "x", text: (cb[2] ?? "").trim() };
    return { done: false, text: line.replace(/^[-*]\s+/, "").replace(/^\d+[.)]\s+/, "").trim() };
  }).map((i) => ({ checked: i.done, text: i.text }));
}

function serialize(items: Item[]): string {
  return renderChecklist(items.filter((i) => i.text.trim().length > 0).map((i) => ({ text: i.text, done: i.checked })));
}

/** A textarea that grows to fit its content so long criteria are fully readable (no horizontal clip). */
function AutoTextarea(
  props: { value: string; checked: boolean; onChange: (v: string) => void; onCommit: () => void; onFocus: () => void },
): JSX.Element {
  const ref = useRef<HTMLTextAreaElement>(null);
  const resize = (): void => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  };
  useEffect(resize, [props.value]);
  return (
    <textarea
      ref={ref}
      rows={1}
      className={`flex-1 resize-none bg-input text-fg-input px-2 py-1 rounded-sm leading-snug overflow-hidden ${props.checked ? "line-through text-fg-muted" : ""}`}
      value={props.value}
      placeholder="Acceptance criterion…"
      onFocus={props.onFocus}
      onChange={(e) => { props.onChange(e.target.value); resize(); }}
      onBlur={props.onCommit}
    />
  );
}

/** An editable checklist backed by a single markdown string (no schema change). Toggling, editing,
 *  adding, and removing items all reserialize to `- [ ]`/`- [x]` lines and autosave. */
export function ChecklistField(
  { label, value, onSave }: { label: string; value: string; onSave: (v: string) => void },
): JSX.Element {
  const [items, setItems] = useState<Item[]>(() => parse(value));
  const editing = useRef(false);
  // The serialized list at the moment an item gained focus. Blur saves only if the user changed it
  // since; an untouched list adopts the newest `value` (an external edit that arrived while focused)
  // instead of saving its stale items over it. An edit reverted to this text counts as untouched.
  const focusSnapshot = useRef<string | null>(null);
  // The `value` prop at the moment of focus. An untouched list adopts `value` only if it changed
  // since: right after another item saved, `value` still holds the pre-save text until the host
  // echoes the write back, and adopting it then would revert (and a following tick would re-save
  // over) the user's own just-saved edit.
  const focusValue = useRef(value);

  // Re-sync from the source string when it changes externally and we're not mid-edit.
  useEffect(() => {
    if (!editing.current) setItems(parse(value));
  }, [value]);

  const commit = (next: Item[]): void => {
    setItems(next);
    const serialized = serialize(next);
    if (serialized !== value) onSave(serialized);
  };

  const addItem = (): void => {
    editing.current = true;
    setItems((cur) => [...cur, { checked: false, text: "" }]);
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <label className="text-sm text-fg-muted">{label}</label>
        <button onClick={addItem} aria-label="Add criterion" title="Add criterion" className="text-fg-muted hover:text-fg">
          <span className="codicon codicon-add" aria-hidden="true" />
        </button>
      </div>
      {items.length === 0 ? (
        <div className="text-sm text-fg-muted">No criteria yet.</div>
      ) : (
        <ul className="space-y-1">
          {items.map((it, idx) => (
            <li key={idx} className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-1.5 shrink-0"
                checked={it.checked}
                onChange={() => commit(items.map((x, i) => (i === idx ? { ...x, checked: !x.checked } : x)))}
                aria-label={it.checked ? "Mark incomplete" : "Mark complete"}
              />
              <AutoTextarea
                value={it.text}
                checked={it.checked}
                onFocus={() => {
                  editing.current = true;
                  focusSnapshot.current = serialize(items);
                  focusValue.current = value;
                }}
                onChange={(v) => setItems((cur) => cur.map((x, i) => (i === idx ? { ...x, text: v } : x)))}
                onCommit={() => {
                  editing.current = false;
                  const atFocus = focusSnapshot.current;
                  focusSnapshot.current = null;
                  if (atFocus !== null && serialize(items) === atFocus) {
                    if (value !== focusValue.current) setItems(parse(value));
                    return;
                  }
                  commit(items);
                }}
              />
              <button onClick={() => commit(items.filter((_, i) => i !== idx))} aria-label="Remove criterion" className="mt-1 shrink-0 text-fg-muted hover:text-fg">
                <span className="codicon codicon-close" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
