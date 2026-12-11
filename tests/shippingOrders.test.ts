import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { cleanShippingOrders } from "@/lib/restaurants/shipping";
import {
  listShippingDates,
  loadProductionDay,
  loadShippingOrders,
  saveShippingOrders,
  SHIPPING_ORDER_ROUND,
} from "@/lib/supabase/saveProduction";

type Row = Record<string, unknown>;

/** 읽기(select·eq·contains·in·order·limit)와 쓰기(insert·update·delete)를 흉내 내는 메모리 DB. */
function memoryDb() {
  const tables: Record<string, Row[]> = { production_jobs: [], production_rows: [] };
  let nextId = 100;
  const client = {
    from(name: string) {
      const table = tables[name];
      const filters: Array<(r: Row) => boolean> = [];
      let sort: [string, boolean] | null = null;
      let max = Infinity;
      let mode: "select" | "update" | "delete" = "select";
      let patch: Row = {};
      let inserted: Row[] | null = null;
      const run = () => {
        if (inserted) return inserted;
        let rows = table.filter((r) => filters.every((f) => f(r)));
        if (mode === "update") rows.forEach((r) => Object.assign(r, patch));
        if (mode === "delete") tables[name] = table.filter((r) => !rows.includes(r));
        if (sort) {
          const [col, asc] = sort;
          rows = [...rows].sort((a, b) => (asc ? 1 : -1) * (Number(a[col]) - Number(b[col])));
        }
        return rows.slice(0, max);
      };
      const q = {
        select: () => q,
        insert(value: Row | Row[]) {
          const list = (Array.isArray(value) ? value : [value]).map((v) => ({
            id: nextId++,
            created_at: "2026-12-11T03:00:00Z",
            ...v,
          }));
          table.push(...list);
          inserted = list;
          return q;
        },
        update(value: Row) {
          mode = "update";
          patch = value;
          return q;
        },
        delete() {
          mode = "delete";
          return q;
        },
        eq(col: string, v: unknown) {
          filters.push((r) => r[col] === v);
          return q;
        },
        contains(col: string, vs: unknown[]) {
          filters.push((r) => vs.every((v) => (r[col] as unknown[] | undefined)?.includes(v)));
          return q;
        },
        in(col: string, vs: unknown[]) {
          filters.push((r) => vs.includes(r[col]));
          return q;
        },
        order(col: string, o: { ascending: boolean }) {
          sort = [col, o.ascending];
          return q;
        },
        limit(n: number) {
          max = n;
          return q;
        },
        single: () => Promise.resolve({ data: run()[0] ?? null, error: null }),
        then(resolve: (v: { data: Row[]; error: null }) => unknown) {
          return Promise.resolve(resolve({ data: run(), error: null }));
        },
      };
      return q;
    },
  } as unknown as SupabaseClient;
  return { client, tables };
}

const o = (id: string, restaurant: string, item: string, qty = 1) => ({ id, restaurant, item, qty });

describe("shipping orders saved per date", () => {
  it("saves and reloads a date's orders; other dates stay separate", async () => {
    const { client } = memoryDb();
    const first = await saveShippingOrders(client, "2026-12-11", [o("a", "킹맥", "육회 4kg")], null);
    expect(first.ok).toBe(true);
    await saveShippingOrders(client, "2026-12-12", [o("b", "골든비프", "육회 2kg", 2)], null);

    const day = await loadShippingOrders(client, "2026-12-11");
    expect(day.ok && day.orders).toEqual([o("a", "킹맥", "육회 4kg")]);
    const dates = await listShippingDates(client);
    expect(dates.ok && dates.dates).toEqual([
      { date: "2026-12-12", lines: 1 },
      { date: "2026-12-11", lines: 1 },
    ]);
  });

  it("refuses a save based on an old version and returns the latest (two PCs)", async () => {
    const { client } = memoryDb();
    const pcA = await saveShippingOrders(client, "2026-12-11", [o("a", "킹맥", "육회 4kg")], null);
    if (!pcA.ok) throw new Error("save failed");
    // PC B는 아직 아무것도 없는 줄 알고(null) 저장하려 합니다.
    const pcB = await saveShippingOrders(client, "2026-12-11", [o("b", "골든비프", "육회 2kg")], null);
    expect(pcB.ok).toBe(false);
    if (pcB.ok || !pcB.conflict) throw new Error("expected conflict");
    expect(pcB.orders).toEqual([o("a", "킹맥", "육회 4kg")]);
    // 화면은 최신 오더에 자기 변경을 얹어 다시 저장합니다.
    const retry = await saveShippingOrders(client, "2026-12-11", [...pcB.orders, o("b", "골든비프", "육회 2kg")], pcB.jobId);
    expect(retry.ok && retry.orders.map((x) => x.id)).toEqual(["a", "b"]);
  });

  it("keeps an emptied date out of the date list", async () => {
    const { client } = memoryDb();
    const saved = await saveShippingOrders(client, "2026-12-11", [o("a", "킹맥", "육회 4kg")], null);
    if (!saved.ok) throw new Error("save failed");
    await saveShippingOrders(client, "2026-12-11", [], saved.jobId);
    const dates = await listShippingDates(client);
    expect(dates.ok && dates.dates).toEqual([]);
  });

  it("does not show shipping orders as a production round", async () => {
    const { client } = memoryDb();
    await saveShippingOrders(client, "2026-12-11", [o("a", "킹맥", "육회 4kg")], null);
    const day = await loadProductionDay(client, "2026-12-11");
    expect(day.ok && day.rounds.map((r) => r.round)).not.toContain(SHIPPING_ORDER_ROUND);
    expect(day.ok && day.rounds).toEqual([]);
  });

  it("drops broken order lines", () => {
    expect(
      cleanShippingOrders([
        o("a", "킹맥", "육회 4kg", 2),
        o("b", "", "육회 4kg"),
        o("c", "킹맥", "육회 4kg", 0),
        o("d", "킹맥", "육회 4kg", 1.5),
        o("a", "골든비프", "육회 2kg"),
      ]),
    ).toEqual([o("a", "킹맥", "육회 4kg", 2), o("a-1", "골든비프", "육회 2kg")]);
  });
});
