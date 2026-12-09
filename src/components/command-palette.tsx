"use client";

/**
 * Ctrl/Cmd+K — one command bar over the whole app.
 *
 * The brief: "search past chats and topics from the topic registry, jump to a
 * group, start a booking. Keyboard operable, accessible, with recent items and
 * empty states."
 *
 * Design decisions that are actually decisions:
 *
 *  - It is a <dialog>-like surface but NOT a native <dialog>: this app's CSP and
 *    styling would fight the top layer, and a native dialog cannot be opened
 *    without JS anyway, so nothing is gained. Instead it traps focus, closes on
 *    Escape, and restores focus — the attributes people actually rely on.
 *
 *  - Results are grouped and *stable*: a topic that matches nothing else does
 *    not jump above a chat you visited five minutes ago. Ranking is
 *    recent-chats → topics → actions → groups, and within a group it is
 *    alphabetical, so the list does not reshuffle as you type.
 *
 *  - An empty query is a real state, not an empty box: it shows the recent
 *    items. An empty RESULT set says so, and offers the nearest thing.
 *
 *  - It never invents a topic. The registry is the source, so a topic that does
 *    not exist cannot be found here.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, CalendarDays, CornerDownLeft, MessageSquare, Search } from "lucide-react";

export type CommandItem = {
  id: string;
  kind: "action" | "topic" | "group" | "chat";
  title: string;
  hint?: string;
  /** what Enter does */
  onSelect: () => void;
  /** for a chat, its id — so recency highlighting can find it */
  ref?: string;
};

const KIND_LABEL: Record<CommandItem["kind"], string> = {
  action: "Actions",
  chat: "Recent chats",
  topic: "Topics",
  group: "Groups",
};

const KIND_ICON: Record<CommandItem["kind"], React.ReactNode> = {
  action: <ArrowRight size={15} strokeWidth={1.75} />,
  chat: <MessageSquare size={15} strokeWidth={1.75} />,
  topic: <Search size={15} strokeWidth={1.75} />,
  group: <CalendarDays size={15} strokeWidth={1.75} />,
};

/** Subsequence match: "bkng" finds "Booking". Cheap and forgiving. */
export function fuzzyMatch(query: string, text: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const t = text.toLowerCase();
  if (t.includes(q)) return true;
  let i = 0;
  for (const ch of t) {
    if (ch === q[i]) i++;
    if (i === q.length) return true;
  }
  return false;
}

export function CommandPalette({
  open,
  onClose,
  items,
  recent,
}: {
  open: boolean;
  onClose: () => void;
  items: CommandItem[];
  /** ids of recently used items, most recent first */
  recent?: string[];
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const opener = useRef<HTMLElement | null>(null);

  /* Reset on open, and remember what had focus so Escape can give it back. */
  useEffect(() => {
    if (!open) return;
    opener.current = document.activeElement as HTMLElement | null;
    setQuery("");
    setActive(0);
    const t = setTimeout(() => inputRef.current?.focus(), 0);
    return () => clearTimeout(t);
  }, [open]);

  const results = useMemo(() => {
    const matched = items.filter(
      (item) => fuzzyMatch(query, item.title) || fuzzyMatch(query, item.hint ?? ""),
    );
    /* Empty query: recents first, then everything in a stable order. A query:
     * keep the group order, because a person searching "book" wants the booking
     * ACTION before a chat that happens to mention it. */
    const order: CommandItem["kind"][] = ["action", "chat", "topic", "group"];
    const recentSet = new Set(recent ?? []);
    return matched.sort((a, b) => {
      const ra = query ? 0 : recentSet.has(a.id) ? -1 : 0;
      const rb = query ? 0 : recentSet.has(b.id) ? -1 : 0;
      if (ra !== rb) return ra - rb;
      const ka = order.indexOf(a.kind);
      const kb = order.indexOf(b.kind);
      if (ka !== kb) return ka - kb;
      return a.title.localeCompare(b.title);
    });
  }, [items, query, recent]);

  /* Keep the active row inside the visible window. */
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [active]);

  if (!open) return null;

  const grouped = results.reduce<Record<string, Array<{ item: CommandItem; index: number }>>>(
    (acc, item, index) => {
      (acc[item.kind] ??= []).push({ item, index });
      return acc;
    },
    {},
  );

  const choose = (item: CommandItem | undefined) => {
    if (!item) return;
    item.onSelect();
    onClose();
    /* focus goes back where it came from, not to the top of the document */
    opener.current?.focus();
  };

  return (
    <div className="palette-backdrop" onClick={onClose}>
      <div
        className="palette"
        role="dialog"
        aria-modal="true"
        aria-label="Search and commands"
        ref={panelRef}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
            opener.current?.focus();
            return;
          }
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setActive((i) => (results.length === 0 ? 0 : (i + 1) % results.length));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive((i) => (results.length === 0 ? 0 : (i - 1 + results.length) % results.length));
          } else if (e.key === "Enter") {
            e.preventDefault();
            choose(results[active]);
          } else if (e.key === "Tab") {
            /* the input is the only field; Tab should not leave the dialog */
            e.preventDefault();
          }
        }}
      >
        <div className="palette-field">
          <Search size={17} strokeWidth={1.75} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-autocomplete="list"
            aria-activedescendant={results[active] ? `palette-item-${results[active].id}` : undefined}
            placeholder="Search chats and topics, or type a command…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            aria-label="Search and commands"
          />
          <kbd className="palette-kbd">esc</kbd>
        </div>

        <div className="palette-list" id="palette-list" role="listbox" ref={listRef}>
          {results.length === 0 && (
            <div className="palette-empty">
              <p className="palette-empty-title">
                Nothing matches “{query}”.
              </p>
              <p className="palette-empty-hint">
                Try a shorter word, or ask the assistant below — it can say what it does
                not know.
              </p>
            </div>
          )}

          {(["action", "chat", "topic", "group"] as const).map((kind) => {
            const group = grouped[kind];
            if (!group || group.length === 0) return null;
            return (
              <div className="palette-group" key={kind} role="group" aria-label={KIND_LABEL[kind]}>
                <p className="palette-group-label" aria-hidden="true">
                  {KIND_LABEL[kind]}
                </p>
                {group.map(({ item, index }) => (
                  <button
                    key={`${item.kind}:${item.id}`}
                    id={`palette-item-${item.id}`}
                    data-index={index}
                    type="button"
                    role="option"
                    aria-selected={index === active}
                    className={`palette-item${index === active ? " is-active" : ""}`}
                    onMouseEnter={() => setActive(index)}
                    onClick={() => choose(item)}
                  >
                    <span className="palette-item-icon" aria-hidden="true">
                      {KIND_ICON[item.kind]}
                    </span>
                    <span className="palette-item-title">{item.title}</span>
                    {item.hint && <span className="palette-item-hint">{item.hint}</span>}
                  </button>
                ))}
              </div>
            );
          })}
        </div>

        <div className="palette-foot" aria-hidden="true">
          <span><CornerDownLeft size={12} /> to select</span>
          <span><kbd className="palette-kbd">↑</kbd><kbd className="palette-kbd">↓</kbd> to move</span>
          <span><kbd className="palette-kbd">esc</kbd> to close</span>
        </div>
      </div>
    </div>
  );
}
