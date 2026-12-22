/**
 * 매출장부 → 구글 시트 "온라인 매출" 그달 탭.
 * 사람이 하던 일(판매사이트명~배송비금액 11열을 복사해 맨 아래에 붙여넣기)을 그대로 옮깁니다.
 */
import type { ExcelValue } from "@/lib/aggregator/excel";

/** 시트 A~K열 순서 그대로. */
export const LEDGER_COLUMNS = [
  "판매사이트명",
  "결제일",
  "판매사이트 주문번호",
  "수령자명",
  "배송지주소",
  "주문선택사항",
  "주문수량",
  "추가구매옵션",
  "추가구매옵션금액",
  "판매가",
  "배송비금액",
] as const;

/** 새 달 탭 머리줄(A~M). 기존 탭과 같은 이름입니다. */
export const SHEET_HEADER = [
  "플랫폼",
  "결제일",
  "주문번호",
  "수취인명",
  "주소",
  "구매옵션",
  "수량",
  "추가구매옵션",
  "추가구매옵션금액",
  "결제금액",
  "배송비 합계",
  "총 매출",
  "입금일",
] as const;

/** 중복 확인용. 시트에는 넣지 않습니다. */
export const LEDGER_ID_COLUMN = "주문고유번호";

const MAX_ROWS = 2000;
const MAX_CELL = 500;

export interface LedgerRow {
  /** 주문고유번호#파일 안 순번. 같은 파일을 다시 올려도 같은 값입니다. */
  id: string;
  /** 시트 A~K */
  values: string[];
}

function norm(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, "");
}

function text(value: ExcelValue | undefined): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString();
  return String(value).trim();
}

/** 매출장부 행 → 시트 행. 필요한 열이 없으면 missing에 이름을 담고 rows는 비웁니다. */
export function ledgerRows(rows: Record<string, ExcelValue>[]): {
  rows: LedgerRow[];
  missing: string[];
} {
  if (!rows.length) return { rows: [], missing: [] };
  const byNorm = new Map(Object.keys(rows[0]).map((c) => [norm(c), c] as const));
  const wanted = [LEDGER_ID_COLUMN, ...LEDGER_COLUMNS];
  const missing = wanted.filter((name) => !byNorm.has(norm(name)));
  if (missing.length) return { rows: [], missing };
  const idCol = byNorm.get(norm(LEDGER_ID_COLUMN))!;
  const cols = LEDGER_COLUMNS.map((name) => byNorm.get(norm(name))!);
  const out: LedgerRow[] = [];
  const seen = new Map<string, number>();
  for (const row of rows) {
    const orderId = text(row[idCol]);
    if (!orderId) continue;
    // 한 주문에 상품이 여러 줄(같은 상품 두 줄도 있음)이라 파일 안 순번을 붙입니다.
    const n = (seen.get(orderId) ?? 0) + 1;
    seen.set(orderId, n);
    out.push({ id: `${orderId}#${n}`, values: cols.map((c) => text(row[c])) });
  }
  return { rows: out, missing: [] };
}

/** 생산일자 "2027-01-02" → 새로 만들 탭 이름 "27년1월". */
export function newMonthTabName(date: string): string {
  const [y, m] = date.split("-");
  return `${y.slice(2)}년${Number(m)}월`;
}

/** 생산일자 → 찾아볼 탭 이름들(예전 이름 "26년10", "26년09월"도). */
export function monthTabNames(date: string): string[] {
  const [y, m] = date.split("-");
  const yy = y.slice(2);
  return [newMonthTabName(date), `${yy}년${m}월`, `${yy}년${m}`, `${yy}년${Number(m)}`];
}

function previousMonth(date: string): string {
  const [y, m] = date.split("-").map(Number);
  return m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, "0")}-01`;
}

/** 시트에 쓸 한 줄: A~K 매출장부 + L 총 매출 수식(기존 탭과 같은 =J+K). */
export function sheetRowValues(values: string[], row: number): string[] {
  return [...values, `=J${row}+K${row}`];
}

export function findMonthTab(date: string, titles: string[]): string | null {
  const byNorm = new Map(titles.map((t) => [norm(t), t] as const));
  for (const name of monthTabNames(date)) {
    const hit = byNorm.get(norm(name));
    if (hit) return hit;
  }
  return null;
}

/** 이미 보낸 주문고유번호와 같은 묶음 안의 중복을 뺍니다. */
export function newLedgerRows(rows: LedgerRow[], sent: Iterable<string>): LedgerRow[] {
  const seen = new Set(sent);
  return rows.filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
}

/** 요청 본문 검사. 모양이 틀리면 null. */
export function cleanLedgerRows(input: unknown): LedgerRow[] | null {
  if (!Array.isArray(input) || input.length > MAX_ROWS) return null;
  const out: LedgerRow[] = [];
  for (const item of input) {
    const id = (item as { id?: unknown })?.id;
    const values = (item as { values?: unknown })?.values;
    if (typeof id !== "string" || !id.trim() || id.length > 64) return null;
    if (!Array.isArray(values) || values.length !== LEDGER_COLUMNS.length) return null;
    if (!values.every((v) => typeof v === "string" && v.length <= MAX_CELL)) return null;
    out.push({ id: id.trim(), values: values as string[] });
  }
  return out;
}

export interface SheetTab {
  title: string;
  sheetId: number;
  rowCount: number;
  /** 탭 순서(0부터). */
  index: number;
}

/** 구글 시트에 하는 일만 모아둔 것. 테스트에서는 가짜로 바꿉니다. */
export interface SheetsApi {
  tabs(): Promise<SheetTab[]>;
  /** A열에서 값이 있는 마지막 줄 번호(1부터). 비었으면 0. */
  lastRow(title: string): Promise<number>;
  addRows(sheetId: number, count: number): Promise<void>;
  /** A열부터 values를 씁니다(붙여넣기처럼 숫자·날짜·수식 해석). */
  write(title: string, startRow: number, values: string[][]): Promise<void>;
  /** 머리줄(A~M)이 있는 새 탭을 index 자리에 만듭니다. */
  addTab(title: string, index: number): Promise<SheetTab>;
}

export type AppendResult =
  | {
      ok: true;
      tab: string | null;
      added: number;
      skipped: number;
      startRow: number | null;
      ids: string[];
      /** 이번에 새로 만든 탭이면 true. */
      created?: boolean;
    }
  | { ok: false; code: "error"; error: string };

/** 아직 안 보낸 행만 그달 탭 맨 아래(A열 기준)에 붙입니다. 그달 탭이 없으면 새로 만듭니다. */
export async function appendLedger(
  api: SheetsApi,
  date: string,
  rows: LedgerRow[],
  sent: Iterable<string>,
): Promise<AppendResult> {
  const fresh = newLedgerRows(rows, sent);
  const skipped = rows.length - fresh.length;
  if (!fresh.length) return { ok: true, tab: null, added: 0, skipped, startRow: null, ids: [] };
  try {
    const tabs = await api.tabs();
    const found = findMonthTab(date, tabs.map((t) => t.title));
    let tab = tabs.find((t) => t.title === found);
    let created = false;
    if (!tab) {
      // 지난달 탭 바로 앞(왼쪽)에 둡니다. 지금 탭들이 최근 달부터 놓여 있어서입니다.
      const prevTitle = findMonthTab(previousMonth(date), tabs.map((t) => t.title));
      const prev = tabs.find((t) => t.title === prevTitle);
      tab = await api.addTab(newMonthTabName(date), prev ? prev.index : 0);
      created = true;
    }
    const startRow = Math.max(await api.lastRow(tab.title), 1) + 1;
    const endRow = startRow + fresh.length - 1;
    if (endRow > tab.rowCount) await api.addRows(tab.sheetId, endRow - tab.rowCount);
    await api.write(tab.title, startRow, fresh.map((r, i) => sheetRowValues(r.values, startRow + i)));
    return {
      ok: true,
      tab: tab.title,
      added: fresh.length,
      skipped,
      startRow,
      ids: fresh.map((r) => r.id),
      ...(created ? { created } : {}),
    };
  } catch (err) {
    return { ok: false, code: "error", error: err instanceof Error ? err.message : String(err) };
  }
}
