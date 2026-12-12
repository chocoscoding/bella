"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { BRAND } from "./brand";
import type { CartLine, CartProblem, CartProblemCode, MenuItem } from "./api";

/** A bag line with display data cached so the bag renders before the menu loads. */
export type BagLine = CartLine & { key: string; name: string; unitPrice: number; options: string[] };

/** A line the kitchen can't take as it is, and why. Not saved: it's rechecked on every visit. */
export type LineIssue = { code: CartProblemCode; message: string };

const KEY = `bella-bag-${BRAND}`;

type Bag = {
  lines: BagLine[];
  count: number;
  subtotal: number;
  ready: boolean;
  add: (item: MenuItem, modifierIds: string[], quantity: number, note: string) => void;
  /** Swaps a line for a re-chosen one (Choose again), keeping its place in the cart. */
  replace: (key: string, item: MenuItem, modifierIds: string[], quantity: number, note: string) => void;
  /** Lines that need the guest's attention, by line key. */
  issues: Record<string, LineIssue>;
  /** Flags lines from a 422's problems; `sent` is the lines as they were sent (problems index into it). */
  flag: (problems: CartProblem[], sent: BagLine[]) => void;
  clearIssues: () => void;
  setQuantity: (key: string, quantity: number) => void;
  remove: (key: string) => void;
  clear: () => void;
  /** Refreshes saved lines from the live menu (names, prices, dropped options) and flags lines that can't be ordered. */
  syncWith: (items: MenuItem[]) => void;
};

const BagContext = createContext<Bag | null>(null);

export function BagProvider({ children }: { children: React.ReactNode }) {
  const [lines, setLines] = useState<BagLine[]>([]);
  const [ready, setReady] = useState(false);
  const [issues, setIssues] = useState<Record<string, LineIssue>>({});
  const forget = (key: string) =>
    setIssues((c) => {
      if (!(key in c)) return c;
      const { [key]: _gone, ...rest } = c;
      return rest;
    });

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) || "[]");
      if (Array.isArray(saved)) setLines(saved);
    } catch {}
    setReady(true);
  }, []);

  useEffect(() => {
    if (!ready) return;
    try {
      localStorage.setItem(KEY, JSON.stringify(lines));
    } catch {}
  }, [lines, ready]);

  const add = useCallback((item: MenuItem, modifierIds: string[], quantity: number, note: string) => {
    const line = makeLine(item, modifierIds, quantity, note);
    setLines((current) => merge(current, line, current.length));
  }, []);

  const replace = useCallback((key: string, item: MenuItem, modifierIds: string[], quantity: number, note: string) => {
    const line = makeLine(item, modifierIds, quantity, note);
    setLines((current) => {
      const at = current.findIndex((l) => l.key === key);
      return merge(
        current.filter((l) => l.key !== key),
        line,
        at < 0 ? current.length : at,
      );
    });
    setIssues((c) => {
      const { [key]: _old, [line.key]: _new, ...rest } = c;
      return rest;
    });
  }, []);

  const flag = useCallback((problems: CartProblem[], sent: BagLine[]) => {
    setIssues((c) => {
      const next = { ...c };
      for (const p of problems) {
        const line = sent[p.index];
        if (line) next[line.key] = { code: p.code, message: p.message };
      }
      return next;
    });
  }, []);

  const linesRef = useRef(lines);
  linesRef.current = lines;

  // Stable, and reads lines from a ref, so OrderApp's sync effect runs once per menu load.
  const syncWith = useCallback((items: MenuItem[]) => {
    const current = linesRef.current;
    const byId = new Map(items.map((i) => [i.id, i]));
    const found: Record<string, LineIssue> = {};
    const next = current.map((l) => {
      const item = byId.get(l.itemId);
      if (!item) {
        found[l.key] = { code: "item_unavailable", message: `${l.name} is no longer on the menu. Please remove it.` };
        return l;
      }
      if (!item.available) found[l.key] = { code: "sold_out", message: `${item.name} is sold out right now. Please remove it.` };
      const options = item.modifierGroups.flatMap((g) => g.options).filter((o) => l.modifierIds.includes(o.id));
      // Options the menu no longer offers (removed, sold out, staff-only) are dropped, or the API
      // rejects the whole cart; the line is flagged so the guest re-chooses instead of losing them silently.
      const modifierIds = options.map((o) => o.id);
      if (modifierIds.length < l.modifierIds.length)
        found[l.key] = { code: "option_unavailable", message: `An option you picked for ${item.name} isn’t available anymore. Please choose again.` };
      const unitPrice = item.price + options.reduce((s, o) => s + o.price, 0);
      const names = options.map((o) => o.name);
      const same = l.name === item.name && l.unitPrice === unitPrice && names.join() === l.options.join() && modifierIds.length === l.modifierIds.length;
      return same ? l : { ...l, name: item.name, unitPrice, options: names, modifierIds };
    });
    if (next.some((l, i) => l !== current[i])) setLines(next);
    if (Object.keys(found).length) setIssues((c) => ({ ...c, ...found }));
  }, []);

  const value = useMemo<Bag>(
    () => ({
      lines,
      ready,
      count: lines.reduce((s, l) => s + l.quantity, 0),
      subtotal: lines.reduce((s, l) => s + l.unitPrice * l.quantity, 0),
      add,
      replace,
      issues,
      flag,
      clearIssues: () => setIssues({}),
      setQuantity: (key, quantity) => {
        if (quantity < 1) forget(key);
        setLines((c) => (quantity < 1 ? c.filter((l) => l.key !== key) : c.map((l) => (l.key === key ? { ...l, quantity: Math.min(25, quantity) } : l))));
      },
      remove: (key) => {
        forget(key);
        setLines((c) => c.filter((l) => l.key !== key));
      },
      clear: () => {
        setIssues({});
        setLines([]);
      },
      syncWith,
    }),
    [lines, ready, add, replace, issues, flag, syncWith],
  );
  return <BagContext.Provider value={value}>{children}</BagContext.Provider>;
}

const lineKey = (itemId: string, modifierIds: string[], note: string) => [itemId, [...modifierIds].sort().join("."), note.trim()].join("|");

function makeLine(item: MenuItem, modifierIds: string[], quantity: number, note: string): BagLine {
  const options = item.modifierGroups.flatMap((g) => g.options.filter((o) => modifierIds.includes(o.id)));
  const unitPrice = item.price + options.reduce((s, o) => s + o.price, 0);
  return {
    key: lineKey(item.id, modifierIds, note),
    itemId: item.id,
    name: item.name,
    unitPrice,
    options: options.map((o) => o.name),
    modifierIds,
    quantity,
    note: note.trim(),
  };
}

/** Adds a line at `at`, or tops up the quantity of an identical line already in the cart. */
function merge(lines: BagLine[], line: BagLine, at: number): BagLine[] {
  if (lines.some((l) => l.key === line.key))
    return lines.map((l) => (l.key === line.key ? { ...l, quantity: Math.min(25, l.quantity + line.quantity) } : l));
  return [...lines.slice(0, at), line, ...lines.slice(at)];
}

export function useBag() {
  const bag = useContext(BagContext);
  if (!bag) throw new Error("useBag must be used inside <BagProvider>");
  return bag;
}
