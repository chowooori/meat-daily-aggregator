import { describe, expect, it } from "vitest";
import {
  appendLedger,
  cleanLedgerRows,
  findMonthTab,
  fingerprint,
  undoLedger,
  LEDGER_COLUMNS,
  ledgerRows,
  newLedgerRows,
  type SheetsApi,
  type SheetTab,
} from "@/lib/sheets/salesLedger";

function empRow(id: string, opt = "육회 1kg", qty = "1"): Record<string, string> {
  return {
    주문고유번호: id,
    판매사이트명: "쿠팡(신)",
    결제일: "2026-12-21 오후 8:57:00",
    "판매사이트 주문번호": `A-${id}`,
    수령자명: "테스트",
    배송지주소: "테스트 주소",
    주문선택사항: opt,
    주문수량: qty,
    추가구매옵션: "",
    추가구매옵션금액: "0",
    판매가: "35400",
    배송비금액: "0",
    공급가: "0",
    배송예정일: "",
  };
}

function fakeApi(tabs: SheetTab[], last: number) {
  const calls: {
    added?: number;
    write?: { title: string; start: number; values: string[][] };
    newTab?: { title: string; index: number };
    deleted?: { sheetId: number; start: number; end: number };
  } = {};
  /** 가짜 시트 화면: 줄 번호 → A~K 값. */
  const grid = new Map<number, string[]>();
  const api: SheetsApi = {
    tabs: async () => tabs,
    lastRow: async () => (calls.newTab ? 1 : last),
    addTab: async (title, index) => {
      calls.newTab = { title, index };
      return { title, sheetId: 99, rowCount: 1000, index };
    },
    addRows: async (_id, count) => {
      calls.added = count;
    },
    write: async (title, start, values) => {
      calls.write = { title, start, values };
      values.forEach((v, i) => grid.set(start + i, v.slice(0, 11)));
    },
    read: async (_title, range) => {
      const [, a, b] = /A(\d+):K(\d+)/.exec(range)!;
      const out: string[][] = [];
      for (let r = Number(a); r <= Number(b); r++) out.push(grid.get(r) ?? []);
      return out;
    },
    deleteRows: async (sheetId, start, end) => {
      calls.deleted = { sheetId, start, end };
    },
  };
  return { api, calls, grid };
}

describe("ledgerRows", () => {
  it("판매사이트명~배송비금액 11열만 순서대로 뽑습니다", () => {
    const { rows, missing } = ledgerRows([empRow("1")]);
    expect(missing).toEqual([]);
    expect(rows[0].id).toBe("1#1");
    expect(rows[0].values).toHaveLength(LEDGER_COLUMNS.length);
    expect(rows[0].values[0]).toBe("쿠팡(신)");
    expect(rows[0].values[10]).toBe("0");
    expect(ledgerRows([empRow("ID-9")]).rows[0].values).not.toContain("ID-9");
  });

  it("열이 없으면 아무것도 보내지 않습니다", () => {
    const { rows, missing } = ledgerRows([{ 주문선택사항: "육회 1kg", 주문수량: "1" }]);
    expect(rows).toEqual([]);
    expect(missing).toContain("주문고유번호");
  });
});

describe("탭과 중복", () => {
  it("생산일자의 달 탭을 찾습니다 (예전 이름 26년10 도)", () => {
    expect(findMonthTab("2026-12-22", ["26년11월", "26년12월"])).toBe("26년12월");
    expect(findMonthTab("2026-10-02", ["26년10", "26년09"])).toBe("26년10");
    expect(findMonthTab("2027-01-02", ["26년12월"])).toBeNull();
  });

  it("한 주문의 여러 줄(같은 상품 두 줄 포함)은 모두 보내고, 이미 보낸 줄만 뺍니다", () => {
    const { rows } = ledgerRows([empRow("1"), empRow("2"), empRow("2"), empRow("3")]);
    expect(rows.map((r) => r.id)).toEqual(["1#1", "2#1", "2#2", "3#1"]);
    expect(newLedgerRows(rows, ["1#1", "2#1"]).map((r) => r.id)).toEqual(["2#2", "3#1"]);
    expect(newLedgerRows([...rows, rows[3]], []).map((r) => r.id)).toEqual(["1#1", "2#1", "2#2", "3#1"]);
  });
});

describe("appendLedger", () => {
  const tabs = [
    { title: "식당 알림 설정", sheetId: 1, rowCount: 3, index: 0 },
    { title: "26년12월", sheetId: 7, rowCount: 3000, index: 1 },
  ];

  it("A열 마지막 줄 다음부터 씁니다", async () => {
    const { api, calls } = fakeApi(tabs, 2490);
    const { rows } = ledgerRows([empRow("1"), empRow("2")]);
    const result = await appendLedger(api, "2026-12-22", rows, []);
    expect(result).toMatchObject({ ok: true, tab: "26년12월", added: 2, skipped: 0, startRow: 2491 });
    expect(calls.write?.start).toBe(2491);
    expect(calls.write?.values).toHaveLength(2);
    expect(calls.write?.values[0]).toHaveLength(12);
    expect(calls.write?.values[1][11]).toBe("=J2492+K2492");
    expect(calls.added).toBeUndefined();
  });

  it("줄이 모자라면 늘린 다음 씁니다", async () => {
    const { api, calls } = fakeApi([{ ...tabs[1], rowCount: 2491 }], 2490);
    const { rows } = ledgerRows([empRow("1"), empRow("2"), empRow("3")]);
    await appendLedger(api, "2026-12-22", rows, []);
    expect(calls.added).toBe(2);
  });

  it("다 보낸 주문이면 시트를 건드리지 않습니다", async () => {
    const { api, calls } = fakeApi(tabs, 10);
    const { rows } = ledgerRows([empRow("1")]);
    const result = await appendLedger(api, "2026-12-22", rows, ["1#1"]);
    expect(result).toMatchObject({ ok: true, added: 0, skipped: 1 });
    expect(calls.write).toBeUndefined();
  });

  it("그달 탭이 없으면 \"27년1월\" 탭을 지난달 탭 앞에 만들고 2행부터 씁니다", async () => {
    const { api, calls } = fakeApi(tabs, 10);
    const { rows } = ledgerRows([empRow("1")]);
    const result = await appendLedger(api, "2027-01-02", rows, []);
    expect(result).toMatchObject({ ok: true, tab: "27년1월", created: true, startRow: 2 });
    expect(calls.newTab).toEqual({ title: "27년1월", index: 1 });
    expect(calls.write?.values[0][11]).toBe("=J2+K2");
  });
});

describe("cleanLedgerRows", () => {
  it("모양이 틀린 요청은 거절합니다", () => {
    expect(cleanLedgerRows("x")).toBeNull();
    expect(cleanLedgerRows([{ id: "1", values: ["a"] }])).toBeNull();
    const ok = cleanLedgerRows([{ id: " 1 ", values: Array(11).fill("") }]);
    expect(ok?.[0].id).toBe("1");
  });
});

describe("되돌리기", () => {
  const tabs = [{ title: "26년12월", sheetId: 7, rowCount: 3000, index: 0 }];

  it("넣은 줄이 그대로면 그 줄만 지웁니다", async () => {
    const { api, calls } = fakeApi(tabs, 2490);
    const { rows } = ledgerRows([empRow("1"), empRow("2")]);
    const sent = await appendLedger(api, "2026-12-22", rows, []);
    if (!sent.ok || !sent.fingerprint || !sent.startRow) throw new Error("append failed");
    const undone = await undoLedger(api, { tab: "26년12월", startRow: sent.startRow, count: 2, fingerprint: sent.fingerprint });
    expect(undone).toEqual({ ok: true, removed: 2 });
    expect(calls.deleted).toEqual({ sheetId: 7, start: 2491, end: 2492 });
  });

  it("그 사이 줄이 바뀌었으면 지우지 않습니다", async () => {
    const { api, calls, grid } = fakeApi(tabs, 2490);
    const { rows } = ledgerRows([empRow("1"), empRow("2")]);
    const sent = await appendLedger(api, "2026-12-22", rows, []);
    if (!sent.ok || !sent.fingerprint || !sent.startRow) throw new Error("append failed");
    grid.set(2491, ["다른 줄"]);
    const undone = await undoLedger(api, { tab: "26년12월", startRow: sent.startRow, count: 2, fingerprint: sent.fingerprint });
    expect(undone).toMatchObject({ ok: false, code: "changed" });
    expect(calls.deleted).toBeUndefined();
  });

  it("지문은 줄 수와 내용이 같을 때만 같습니다", () => {
    expect(fingerprint([["a"], ["b"]])).toBe(fingerprint([["a", ""], ["b"]]));
    expect(fingerprint([["a"], ["b"]])).not.toBe(fingerprint([["b"], ["a"]]));
    expect(fingerprint([["a"]])).not.toBe(fingerprint([["a"], []]));
  });
});
