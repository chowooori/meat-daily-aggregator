import type { SupabaseClient } from "@supabase/supabase-js";
import {
  cleanWatchBusinesses,
  type WatchBusiness,
} from "@/lib/aggregator/watchBusinesses";
import {
  cleanRestaurantProfiles,
  cleanShippingOrders,
  type RestaurantProfile,
  type ShippingOrder,
} from "@/lib/restaurants/shipping";
import type { LedgerRow, SheetSyncRecord } from "@/lib/sheets/salesLedger";

const BATCH_SIZE = 200;

/** watch: 확인 업체 주문(안내 문구용, 주소 없음). */
export type ProductionRowKind =
  | "pack"
  | "group_kg"
  | "watch"
  | "watch_business"
  | "restaurant_profile"
  | "shipping_order"
  | "sheet_sync";

export interface ProductionRowRecord {
  row_no: number;
  kind: ProductionRowKind;
  product: string | null;
  category: string | null;
  size_label: string | null;
  size_g: number | null;
  unit: string;
  round_1: number | null;
  round_2: number | null;
  round_3: number | null;
  qty_total: number | null;
  payload: Record<string, string | number | null>;
}

export interface SaveProductionInput {
  reportDate: Date;
  sourceFiles: string[];
  rounds: number[];
  skuCount: number;
  packCount: number;
  unmatchedCount: number;
  status: string;
  message: string;
  rows: ProductionRowRecord[];
}

export interface SaveProductionResult {
  ok: boolean;
  jobId?: number;
  error?: string;
}

function ymd(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function roundQty(
  row: Record<string, string | number>,
  roundNo: number,
): number | null {
  const key = `${roundNo}차`;
  if (!(key in row)) return null;
  const n = Number(row[key] ?? 0);
  return Number.isFinite(n) ? n : 0;
}

export function buildProductionRows(
  packRows: Array<Record<string, string | number>>,
  groupRows: Array<Record<string, string | number>>,
  rounds: number[],
): ProductionRowRecord[] {
  const records: ProductionRowRecord[] = [];
  let rowNo = 1;

  for (const row of packRows) {
    records.push({
      row_no: rowNo++,
      kind: "pack",
      product: String(row.상품 ?? row.품목 ?? ""),
      category: String(row.품목 ?? row.구분 ?? ""),
      size_label: String(row.용량 ?? ""),
      size_g: Number(row.grams || 0) || null,
      unit: "개",
      round_1: rounds.includes(1) ? roundQty(row, 1) : null,
      round_2: rounds.includes(2) ? roundQty(row, 2) : null,
      round_3: rounds.includes(3) ? roundQty(row, 3) : null,
      qty_total: Number(row.합계 ?? 0) || 0,
      payload: {
        상품: String(row.상품 ?? ""),
        품목: String(row.품목 ?? ""),
        용량: String(row.용량 ?? ""),
        합계: Number(row.합계 ?? 0),
      },
    });
  }

  for (const row of groupRows) {
    records.push({
      row_no: rowNo++,
      kind: "group_kg",
      product: String(row.품목 ?? ""),
      category: String(row.품목 ?? ""),
      size_label: String(row.단위 ?? "kg"),
      size_g: null,
      unit: "kg",
      round_1: rounds.includes(1) ? roundQty(row, 1) : null,
      round_2: rounds.includes(2) ? roundQty(row, 2) : null,
      round_3: rounds.includes(3) ? roundQty(row, 3) : null,
      qty_total: Number(row.합계 ?? 0) || 0,
      payload: {
        품목: String(row.품목 ?? ""),
        단위: String(row.단위 ?? "kg"),
        합계: Number(row.합계 ?? 0),
      },
    });
  }

  return records;
}

export async function insertProductionJob(
  supabase: SupabaseClient,
  input: SaveProductionInput,
): Promise<SaveProductionResult> {
  const { data: job, error: jobError } = await supabase
    .from("production_jobs")
    .insert({
      report_date: ymd(input.reportDate),
      source_files: input.sourceFiles,
      rounds: input.rounds,
      sku_count: input.skuCount,
      pack_count: input.packCount,
      unmatched_count: input.unmatchedCount,
      // 행까지 다 들어가기 전에는 불러오기에서 빠지도록 "saving"으로 넣습니다.
      status: "saving",
      message: input.message,
    })
    .select("id")
    .single();

  if (jobError || !job) {
    return {
      ok: false,
      error: jobError?.message ?? "집계 작업을 저장하지 못했습니다.",
    };
  }

  const jobId = job.id as number;
  for (let start = 0; start < input.rows.length; start += BATCH_SIZE) {
    const chunk = input.rows.slice(start, start + BATCH_SIZE).map((row) => ({
      ...row,
      job_id: jobId,
    }));
    const { error: rowError } = await supabase.from("production_rows").insert(chunk);
    if (rowError) {
      await supabase.from("production_jobs").delete().eq("id", jobId);
      return {
        ok: false,
        error: rowError.message,
      };
    }
  }

  const { error: statusError } = await supabase
    .from("production_jobs")
    .update({ status: input.status })
    .eq("id", jobId);
  if (statusError) {
    return { ok: false, error: statusError.message };
  }

  return { ok: true, jobId };
}

export interface SavedRoundRow {
  product: string;
  sizeLabel: string;
  sizeG: number | null;
  qty: number;
  /** 식당 주문 줄의 식당 이름. 엑셀 차수에는 없습니다. */
  memo?: string;
}

/** 한 날짜에서 차수별로 가장 최근에 저장된 집계. round 0은 식당 주문 묶음입니다. */
export interface SavedRound {
  round: number;
  jobId: number;
  savedAt: string;
  packCount: number;
  rows: SavedRoundRow[];
  /** 저장해 둔 확인 업체 주문. 안내 문구를 다시 만들 때 씁니다. */
  watch: Array<{ business: string; item: string; qty: number }>;
}

type JobRecord = {
  id: number;
  created_at: string;
  rounds: number[] | null;
};

type RowRecord = {
  job_id: number;
  kind?: string;
  category: string | null;
  product: string | null;
  size_label: string | null;
  size_g: number | null;
  round_1: number | string | null;
  round_2: number | string | null;
  round_3: number | string | null;
  qty_total: number | string | null;
  payload: Record<string, unknown> | null;
};

function savedRoundQty(row: RowRecord, round: number, jobRounds: number[]): number {
  const key = `round_${round}` as "round_1" | "round_2" | "round_3";
  const value = round >= 1 && round <= 3 ? row[key] : null;
  if (value !== null && value !== undefined) return Number(value) || 0;
  // 차수 하나만 담은 job은 합계가 곧 그 차수 수량입니다.
  return jobRounds.length === 1 ? Number(row.qty_total) || 0 : 0;
}

export async function loadProductionDay(
  supabase: SupabaseClient,
  reportDate: string,
): Promise<{ ok: true; rounds: SavedRound[] } | { ok: false; error: string }> {
  const { data: jobs, error: jobError } = await supabase
    .from("production_jobs")
    .select("id, created_at, rounds")
    .eq("report_date", reportDate)
    .in("status", ["ok", "partial"])
    .order("id", { ascending: false });
  if (jobError) return { ok: false, error: jobError.message };

  const latest = new Map<number, JobRecord>();
  for (const job of (jobs ?? []) as JobRecord[]) {
    for (const round of job.rounds ?? []) {
      // 식당 송장 오더는 생산 집계가 아니라 따로 불러옵니다.
      if (round === SHIPPING_ORDER_ROUND || round === SHEET_SYNC_ROUND) continue;
      if (!latest.has(round)) latest.set(round, job);
    }
  }
  if (!latest.size) return { ok: true, rounds: [] };

  const jobIds = [...new Set([...latest.values()].map((job) => job.id))];
  const { data: rows, error: rowError } = await supabase
    .from("production_rows")
    .select("job_id, kind, category, product, size_label, size_g, round_1, round_2, round_3, qty_total, payload")
    .in("job_id", jobIds)
    .in("kind", ["pack", "watch"])
    .order("row_no", { ascending: true });
  if (rowError) return { ok: false, error: rowError.message };

  const rounds: SavedRound[] = [...latest.entries()]
    .sort(([a], [b]) => a - b)
    .map(([round, job]) => {
      const jobRounds = job.rounds ?? [];
      const jobRows = ((rows ?? []) as RowRecord[]).filter((row) => row.job_id === job.id);
      const watch = jobRows
        .filter((row) => row.kind === "watch")
        .map((row) => ({
          business: String(row.product ?? ""),
          item: String(row.category ?? ""),
          qty: savedRoundQty(row, round, jobRounds),
        }))
        .filter((row) => row.qty > 0);
      const roundRows = jobRows
        .filter((row) => row.kind !== "watch")
        .map((row) => ({
          product: String(row.category || row.product || ""),
          sizeLabel: String(row.size_label ?? ""),
          sizeG: row.size_g === null ? null : Number(row.size_g),
          qty: savedRoundQty(row, round, jobRounds),
          ...(typeof row.payload?.["메모"] === "string" && row.payload["메모"]
            ? { memo: row.payload["메모"] as string }
            : {}),
        }))
        .filter((row) => row.qty > 0);
      return {
        round,
        jobId: job.id,
        savedAt: job.created_at,
        packCount: roundRows.reduce((sum, row) => sum + row.qty, 0),
        rows: roundRows,
        watch,
      };
    });
  return { ok: true, rounds };
}

export async function fetchSavedRounds(
  reportDate: string,
): Promise<{ ok: true; rounds: SavedRound[] } | { ok: false; error: string }> {
  try {
    const response = await fetch(
      `/api/production?date=${encodeURIComponent(reportDate)}`,
    );
    const body = await response.json();
    if (!response.ok || !body.ok) {
      return { ok: false, error: body.error || "저장된 집계를 불러오지 못했습니다." };
    }
    return { ok: true, rounds: body.rounds as SavedRound[] };
  } catch {
    return { ok: false, error: "저장된 집계를 불러오지 못했습니다." };
  }
}

export async function saveProductionJob(
  input: SaveProductionInput,
): Promise<SaveProductionResult> {
  const response = await fetch("/api/production", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...input,
      reportDate: ymd(input.reportDate),
    }),
  });
  const body = (await response.json()) as SaveProductionResult;
  if (!response.ok || !body.ok) {
    return { ok: false, error: body.error || "저장에 실패했습니다." };
  }
  return body;
}

/** 지금까지 저장한 식당 주문(차수 0)에 나온 식당 이름. 자주 쓴 이름이 먼저 옵니다. */
export async function loadRestaurantNames(
  supabase: SupabaseClient,
): Promise<{ ok: true; names: string[] } | { ok: false; error: string }> {
  const { data: jobs, error: jobError } = await supabase
    .from("production_jobs")
    .select("id")
    .contains("rounds", [0])
    .in("status", ["ok", "partial"]);
  if (jobError) return { ok: false, error: jobError.message };
  const jobIds = ((jobs ?? []) as { id: number }[]).map((job) => job.id);
  if (!jobIds.length) return { ok: true, names: [] };

  const { data: rows, error: rowError } = await supabase
    .from("production_rows")
    .select("payload")
    .in("job_id", jobIds);
  if (rowError) return { ok: false, error: rowError.message };

  const counts = new Map<string, number>();
  for (const row of (rows ?? []) as { payload: Record<string, unknown> | null }[]) {
    const name = row.payload?.["메모"];
    if (typeof name !== "string" || !name.trim()) continue;
    counts.set(name.trim(), (counts.get(name.trim()) ?? 0) + 1);
  }
  const names = [...counts.entries()]
    .sort(([a, ca], [b, cb]) => cb - ca || a.localeCompare(b, "ko"))
    .map(([name]) => name);
  return { ok: true, names };
}

export async function fetchRestaurantNames(): Promise<string[]> {
  try {
    const response = await fetch("/api/restaurants");
    const body = await response.json();
    return response.ok && body.ok ? (body.names as string[]) : [];
  } catch {
    return [];
  }
}

/** 확인 업체 목록은 날짜와 상관없는 설정이라, 이 표에 날짜 1900-01-01·차수 -9 묶음으로 저장합니다. 최신 저장분이 현재 목록입니다. */
export const WATCH_SETTINGS_ROUND = -9;
const WATCH_SETTINGS_DATE = "1900-01-01";

export async function loadWatchBusinesses(
  supabase: SupabaseClient,
): Promise<{ ok: true; businesses: WatchBusiness[] | null } | { ok: false; error: string }> {
  const { data: jobs, error: jobError } = await supabase
    .from("production_jobs")
    .select("id")
    .eq("report_date", WATCH_SETTINGS_DATE)
    .contains("rounds", [WATCH_SETTINGS_ROUND])
    .in("status", ["ok"])
    .order("id", { ascending: false })
    .limit(1);
  if (jobError) return { ok: false, error: jobError.message };
  const latest = ((jobs ?? []) as { id: number }[])[0];
  if (!latest) return { ok: true, businesses: null };

  const { data: rows, error: rowError } = await supabase
    .from("production_rows")
    .select("product, payload")
    .eq("job_id", latest.id)
    .order("row_no", { ascending: true });
  if (rowError) return { ok: false, error: rowError.message };
  return {
    ok: true,
    businesses: cleanWatchBusinesses(
      ((rows ?? []) as { product: string | null; payload: Record<string, unknown> | null }[]).map(
        (row) => ({ name: row.product ?? "", note: String(row.payload?.["요구사항"] ?? "") }),
      ),
    ),
  };
}

export async function saveWatchBusinesses(
  supabase: SupabaseClient,
  input: unknown,
): Promise<SaveProductionResult & { businesses?: WatchBusiness[] }> {
  const businesses = cleanWatchBusinesses(input);
  const saved = await insertProductionJob(supabase, {
    reportDate: new Date(1900, 0, 1),
    sourceFiles: [],
    rounds: [WATCH_SETTINGS_ROUND],
    skuCount: businesses.length,
    packCount: 0,
    unmatchedCount: 0,
    status: "ok",
    message: `확인 업체 ${businesses.length}곳`,
    rows: businesses.map((b, idx) => ({
      row_no: idx + 1,
      kind: "watch_business",
      product: b.name,
      category: null,
      size_label: null,
      size_g: null,
      unit: "곳",
      round_1: null,
      round_2: null,
      round_3: null,
      qty_total: null,
      payload: { 업체: b.name, 요구사항: b.note },
    })),
  });
  return saved.ok ? { ...saved, businesses } : saved;
}

export async function fetchWatchBusinesses(): Promise<WatchBusiness[] | null> {
  try {
    const response = await fetch("/api/watch-businesses");
    const body = await response.json();
    return response.ok && body.ok ? (body.businesses as WatchBusiness[] | null) : null;
  } catch {
    return null;
  }
}

export async function postWatchBusinesses(
  businesses: WatchBusiness[],
): Promise<{ ok: true; businesses: WatchBusiness[] } | { ok: false; error: string }> {
  try {
    const response = await fetch("/api/watch-businesses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ businesses }),
    });
    const body = await response.json();
    if (!response.ok || !body.ok) return { ok: false, error: body.error || "저장하지 못했습니다." };
    return { ok: true, businesses: body.businesses as WatchBusiness[] };
  } catch {
    return { ok: false, error: "저장하지 못했습니다." };
  }
}

/** 식당 송장용 거래처 목록도 날짜와 상관없는 설정이라, 날짜 1900-01-01·차수 -8 묶음으로 저장합니다. 최신 저장분이 현재 목록입니다. */
export const RESTAURANT_SETTINGS_ROUND = -8;

export async function loadRestaurantProfiles(
  supabase: SupabaseClient,
): Promise<{ ok: true; restaurants: RestaurantProfile[] } | { ok: false; error: string }> {
  const { data: jobs, error: jobError } = await supabase
    .from("production_jobs")
    .select("id")
    .eq("report_date", WATCH_SETTINGS_DATE)
    .contains("rounds", [RESTAURANT_SETTINGS_ROUND])
    .in("status", ["ok"])
    .order("id", { ascending: false })
    .limit(1);
  if (jobError) return { ok: false, error: jobError.message };
  const latest = ((jobs ?? []) as { id: number }[])[0];
  if (!latest) return { ok: true, restaurants: [] };

  const { data: rows, error: rowError } = await supabase
    .from("production_rows")
    .select("payload")
    .eq("job_id", latest.id)
    .order("row_no", { ascending: true });
  if (rowError) return { ok: false, error: rowError.message };
  return {
    ok: true,
    restaurants: cleanRestaurantProfiles(
      ((rows ?? []) as { payload: Record<string, unknown> | null }[]).map((row) => ({
        name: row.payload?.["식당"],
        phone: row.payload?.["전화번호"],
        address: row.payload?.["주소"],
        zip: row.payload?.["우편번호"],
        note: row.payload?.["주의사항"],
        depositor: row.payload?.["입금자명"],
        aliases: row.payload?.["다른이름"],
      })),
    ),
  };
}

export async function saveRestaurantProfiles(
  supabase: SupabaseClient,
  input: unknown,
): Promise<SaveProductionResult & { restaurants?: RestaurantProfile[] }> {
  const restaurants = cleanRestaurantProfiles(input);
  const saved = await insertProductionJob(supabase, {
    reportDate: new Date(1900, 0, 1),
    sourceFiles: [],
    rounds: [RESTAURANT_SETTINGS_ROUND],
    skuCount: restaurants.length,
    packCount: 0,
    unmatchedCount: 0,
    status: "ok",
    message: `식당 송장 거래처 ${restaurants.length}곳`,
    rows: restaurants.map((r, idx) => ({
      row_no: idx + 1,
      kind: "restaurant_profile",
      product: r.name,
      category: null,
      size_label: null,
      size_g: null,
      unit: "곳",
      round_1: null,
      round_2: null,
      round_3: null,
      qty_total: null,
      payload: {
        식당: r.name,
        전화번호: r.phone,
        주소: r.address,
        우편번호: r.zip,
        주의사항: r.note,
        입금자명: r.depositor,
        다른이름: r.aliases.join(", "),
      },
    })),
  });
  return saved.ok ? { ...saved, restaurants } : saved;
}

export async function fetchRestaurantProfiles(): Promise<
  { ok: true; restaurants: RestaurantProfile[] } | { ok: false; error: string }
> {
  try {
    const response = await fetch("/api/restaurant-profiles");
    const body = await response.json();
    if (!response.ok || !body.ok) return { ok: false, error: body.error || "불러오지 못했습니다." };
    return { ok: true, restaurants: body.restaurants as RestaurantProfile[] };
  } catch {
    return { ok: false, error: "불러오지 못했습니다." };
  }
}

export async function postRestaurantProfiles(
  restaurants: RestaurantProfile[],
): Promise<{ ok: true; restaurants: RestaurantProfile[] } | { ok: false; error: string }> {
  try {
    const response = await fetch("/api/restaurant-profiles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ restaurants }),
    });
    const body = await response.json();
    if (!response.ok || !body.ok) return { ok: false, error: body.error || "저장하지 못했습니다." };
    return { ok: true, restaurants: body.restaurants as RestaurantProfile[] };
  } catch {
    return { ok: false, error: "저장하지 못했습니다." };
  }
}

/** 식당 송장 오더는 그 날짜에 차수 -7 묶음으로 저장합니다. 날짜마다 최신 저장분이 현재 오더입니다. */
export const SHIPPING_ORDER_ROUND = -7;

export type ShippingOrdersState = {
  orders: ShippingOrder[];
  /** 지금 오더를 담은 저장 묶음. 저장한 적이 없으면 null. */
  jobId: number | null;
  savedAt: string | null;
};

async function latestShippingJob(
  supabase: SupabaseClient,
  date: string,
): Promise<{ ok: true; job: { id: number; created_at: string } | null } | { ok: false; error: string }> {
  const { data, error } = await supabase
    .from("production_jobs")
    .select("id, created_at")
    .eq("report_date", date)
    .contains("rounds", [SHIPPING_ORDER_ROUND])
    .in("status", ["ok"])
    .order("id", { ascending: false })
    .limit(1);
  if (error) return { ok: false, error: error.message };
  return { ok: true, job: ((data ?? []) as { id: number; created_at: string }[])[0] ?? null };
}

export async function loadShippingOrders(
  supabase: SupabaseClient,
  date: string,
): Promise<({ ok: true } & ShippingOrdersState) | { ok: false; error: string }> {
  const latest = await latestShippingJob(supabase, date);
  if (!latest.ok) return latest;
  if (!latest.job) return { ok: true, orders: [], jobId: null, savedAt: null };
  const { data: rows, error } = await supabase
    .from("production_rows")
    .select("payload")
    .eq("job_id", latest.job.id)
    .order("row_no", { ascending: true });
  if (error) return { ok: false, error: error.message };
  return {
    ok: true,
    jobId: latest.job.id,
    savedAt: latest.job.created_at,
    orders: cleanShippingOrders(
      ((rows ?? []) as { payload: Record<string, unknown> | null }[]).map((row) => ({
        id: row.payload?.["id"],
        restaurant: row.payload?.["식당"],
        item: row.payload?.["품목"],
        qty: row.payload?.["수량"],
        src: row.payload?.["출처"] === "식당주문" ? "restaurant-order" : undefined,
      })),
    ),
  };
}

/**
 * 오더를 저장합니다. baseJobId가 지금 최신 저장분과 다르면(다른 PC가 먼저 저장) 저장하지 않고
 * conflict와 함께 최신 오더를 돌려줍니다. 화면은 그 위에 자기 변경을 다시 얹어 저장합니다.
 */
export async function saveShippingOrders(
  supabase: SupabaseClient,
  date: string,
  input: unknown,
  baseJobId: number | null,
): Promise<
  | ({ ok: true } & ShippingOrdersState)
  | ({ ok: false; conflict: true; error: string } & ShippingOrdersState)
  | { ok: false; conflict?: false; error: string }
> {
  const latest = await latestShippingJob(supabase, date);
  if (!latest.ok) return latest;
  if ((latest.job?.id ?? null) !== baseJobId) {
    const current = await loadShippingOrders(supabase, date);
    if (!current.ok) return current;
    return { ...current, ok: false, conflict: true, error: "다른 PC에서 먼저 저장했습니다." };
  }
  const orders = cleanShippingOrders(input);
  const [y, m, d] = date.split("-").map(Number);
  const saved = await insertProductionJob(supabase, {
    reportDate: new Date(y, m - 1, d),
    sourceFiles: [],
    rounds: [SHIPPING_ORDER_ROUND],
    skuCount: orders.length,
    packCount: orders.reduce((sum, o) => sum + o.qty, 0),
    unmatchedCount: 0,
    status: "ok",
    message: `식당 송장 오더 ${orders.length}줄`,
    rows: orders.map((o, idx) => ({
      row_no: idx + 1,
      kind: "shipping_order",
      product: o.restaurant,
      category: o.item,
      size_label: null,
      size_g: null,
      unit: "개",
      round_1: null,
      round_2: null,
      round_3: null,
      qty_total: o.qty,
      payload: {
        id: o.id,
        식당: o.restaurant,
        품목: o.item,
        수량: o.qty,
        출처: o.src === "restaurant-order" ? "식당주문" : "직접",
      },
    })),
  });
  if (!saved.ok || !saved.jobId) return { ok: false, error: saved.error ?? "저장하지 못했습니다." };
  return { ok: true, orders, jobId: saved.jobId, savedAt: new Date().toISOString() };
}

/** 오더가 있는 날짜(최근 것부터). 날짜마다 최신 저장분의 줄 수입니다. 0줄인 날짜는 뺍니다. */
export async function listShippingDates(
  supabase: SupabaseClient,
): Promise<{ ok: true; dates: Array<{ date: string; lines: number }> } | { ok: false; error: string }> {
  const { data, error } = await supabase
    .from("production_jobs")
    .select("id, report_date, sku_count")
    .contains("rounds", [SHIPPING_ORDER_ROUND])
    .in("status", ["ok"])
    .order("id", { ascending: false })
    .limit(1000);
  if (error) return { ok: false, error: error.message };
  const seen = new Map<string, number>();
  for (const job of (data ?? []) as { report_date: string; sku_count: number | null }[]) {
    const date = String(job.report_date).slice(0, 10);
    if (!seen.has(date)) seen.set(date, Number(job.sku_count) || 0);
  }
  return {
    ok: true,
    dates: [...seen.entries()]
      .filter(([, lines]) => lines > 0)
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([date, lines]) => ({ date, lines })),
  };
}

export type ShippingSaveResult =
  | ({ ok: true } & ShippingOrdersState)
  | ({ ok: false; conflict: true; error: string } & ShippingOrdersState)
  | { ok: false; conflict?: false; error: string };

export async function fetchShippingOrders(
  date: string,
): Promise<({ ok: true } & ShippingOrdersState) | { ok: false; error: string }> {
  try {
    const response = await fetch(`/api/shipping-orders?date=${encodeURIComponent(date)}`, { cache: "no-store" });
    const body = await response.json();
    if (!response.ok || !body.ok) return { ok: false, error: body.error || "오더를 불러오지 못했습니다." };
    return body;
  } catch {
    return { ok: false, error: "오더를 불러오지 못했습니다." };
  }
}

export async function postShippingOrders(
  date: string,
  orders: ShippingOrder[],
  baseJobId: number | null,
): Promise<ShippingSaveResult> {
  try {
    const response = await fetch("/api/shipping-orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date, orders, baseJobId }),
    });
    const body = await response.json();
    if (body?.conflict) return body as ShippingSaveResult;
    if (!response.ok || !body.ok) return { ok: false, error: body.error || "저장하지 못했습니다." };
    return body as ShippingSaveResult;
  } catch {
    return { ok: false, error: "저장하지 못했습니다. 인터넷 연결을 확인하세요." };
  }
}

export async function fetchShippingDates(): Promise<Array<{ date: string; lines: number }> | null> {
  try {
    const response = await fetch("/api/shipping-orders?dates=1", { cache: "no-store" });
    const body = await response.json();
    return response.ok && body.ok ? body.dates : null;
  } catch {
    return null;
  }
}

/** 구글 시트에 보낸 기록(주문고유번호 목록). 생산 집계가 아닙니다. */
export const SHEET_SYNC_ROUND = -6;

/** 최근 시트에 보낸 주문고유번호. 같은 주문을 두 번 넣지 않으려고 씁니다. */
export async function loadSheetSentIds(
  supabase: SupabaseClient,
): Promise<{ ok: true; ids: Set<string> } | { ok: false; error: string }> {
  const { data: jobs, error } = await supabase
    .from("production_jobs")
    .select("id")
    .contains("rounds", [SHEET_SYNC_ROUND])
    .in("status", ["ok"])
    .order("id", { ascending: false })
    .limit(300);
  if (error) return { ok: false, error: error.message };
  const jobIds = ((jobs ?? []) as { id: number }[]).map((j) => j.id);
  const ids = new Set<string>();
  if (!jobIds.length) return { ok: true, ids };
  const { data: rows, error: rowError } = await supabase
    .from("production_rows")
    .select("payload")
    .in("job_id", jobIds)
    .eq("kind", "sheet_sync");
  if (rowError) return { ok: false, error: rowError.message };
  for (const row of (rows ?? []) as { payload: Record<string, unknown> | null }[]) {
    for (const id of String(row.payload?.["ids"] ?? "").split(",")) {
      if (id.trim()) ids.add(id.trim());
    }
  }
  return { ok: true, ids };
}

export async function recordSheetSent(
  supabase: SupabaseClient,
  date: string,
  sent: { tab: string; startRow: number; ids: string[]; fingerprint: string },
): Promise<SaveProductionResult> {
  const [y, m, d] = date.split("-").map(Number);
  return insertProductionJob(supabase, {
    reportDate: new Date(y, m - 1, d),
    sourceFiles: [],
    rounds: [SHEET_SYNC_ROUND],
    skuCount: sent.ids.length,
    packCount: 0,
    unmatchedCount: 0,
    status: "ok",
    message: `구글 시트 ${sent.tab} ${sent.startRow}행부터 ${sent.ids.length}줄`,
    rows: [
      {
        row_no: 1,
        kind: "sheet_sync",
        product: null,
        category: null,
        size_label: null,
        size_g: null,
        unit: "줄",
        round_1: null,
        round_2: null,
        round_3: null,
        qty_total: sent.ids.length,
        payload: {
          탭: sent.tab,
          시작행: sent.startRow,
          줄수: sent.ids.length,
          지문: sent.fingerprint,
          ids: sent.ids.join(","),
        },
      },
    ],
  });
}

export interface SheetSyncEntry extends SheetSyncRecord {
  id: number;
  createdAt: string;
}

function syncEntry(job: { id: number; created_at: string }, payload: Record<string, unknown> | null): SheetSyncEntry | null {
  const tab = String(payload?.["탭"] ?? "");
  const startRow = Number(payload?.["시작행"]);
  const count = Number(payload?.["줄수"]);
  const fp = String(payload?.["지문"] ?? "");
  // 되돌리기 전 기록(지문 없음)은 되돌릴 수 없어 목록에서 뺍니다.
  if (!tab || !startRow || !count || !fp) return null;
  return { id: job.id, createdAt: job.created_at, tab, startRow, count, fingerprint: fp };
}

/** 그 날짜에 시트에 넣은 묶음들(최근 것부터). 되돌린 것은 빠집니다. */
export async function listSheetSyncs(
  supabase: SupabaseClient,
  date: string,
): Promise<{ ok: true; syncs: SheetSyncEntry[] } | { ok: false; error: string }> {
  const { data: jobs, error } = await supabase
    .from("production_jobs")
    .select("id, created_at")
    .eq("report_date", date)
    .contains("rounds", [SHEET_SYNC_ROUND])
    .in("status", ["ok"])
    .order("id", { ascending: false })
    .limit(50);
  if (error) return { ok: false, error: error.message };
  const list = (jobs ?? []) as { id: number; created_at: string }[];
  if (!list.length) return { ok: true, syncs: [] };
  const { data: rows, error: rowError } = await supabase
    .from("production_rows")
    .select("job_id, payload")
    .in("job_id", list.map((j) => j.id))
    .eq("kind", "sheet_sync");
  if (rowError) return { ok: false, error: rowError.message };
  const byJob = new Map(
    ((rows ?? []) as { job_id: number; payload: Record<string, unknown> | null }[]).map((r) => [r.job_id, r.payload]),
  );
  const syncs = list
    .map((job) => syncEntry(job, byJob.get(job.id) ?? null))
    .filter((e): e is SheetSyncEntry => e !== null);
  return { ok: true, syncs };
}

export async function loadSheetSync(
  supabase: SupabaseClient,
  id: number,
): Promise<{ ok: true; sync: SheetSyncEntry | null } | { ok: false; error: string }> {
  const { data: jobs, error } = await supabase
    .from("production_jobs")
    .select("id, created_at, status, rounds")
    .eq("id", id)
    .limit(1);
  if (error) return { ok: false, error: error.message };
  const job = ((jobs ?? []) as { id: number; created_at: string; status: string; rounds: number[] }[])[0];
  if (!job || job.status !== "ok" || !(job.rounds ?? []).includes(SHEET_SYNC_ROUND)) return { ok: true, sync: null };
  const { data: rows, error: rowError } = await supabase
    .from("production_rows")
    .select("payload")
    .eq("job_id", id)
    .eq("kind", "sheet_sync")
    .limit(1);
  if (rowError) return { ok: false, error: rowError.message };
  const payload = ((rows ?? []) as { payload: Record<string, unknown> | null }[])[0]?.payload ?? null;
  return { ok: true, sync: syncEntry(job, payload) };
}

/** 되돌린 묶음은 "보냈다" 기록에서 빠져, 다시 저장하면 다시 들어갑니다. */
export async function markSheetSyncUndone(
  supabase: SupabaseClient,
  id: number,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const { error } = await supabase
    .from("production_jobs")
    .update({ status: "undone", message: "구글 시트에서 되돌림" })
    .eq("id", id);
  return error ? { ok: false, error: error.message } : { ok: true };
}

/**
 * 한 묶음을 지우면 같은 탭에서 그 아래 묶음들이 위로 올라옵니다. 기록의 시작행도 같이 올립니다.
 * (최근 300묶음만 봅니다. 그보다 오래된 줄을 되돌릴 일은 없다고 봅니다.)
 */
export async function shiftLaterSheetSyncs(
  supabase: SupabaseClient,
  removed: { tab: string; startRow: number; count: number },
): Promise<{ ok: true; shifted: number } | { ok: false; error: string }> {
  const { data: jobs, error } = await supabase
    .from("production_jobs")
    .select("id")
    .contains("rounds", [SHEET_SYNC_ROUND])
    .in("status", ["ok"])
    .order("id", { ascending: false })
    .limit(300);
  if (error) return { ok: false, error: error.message };
  const jobIds = ((jobs ?? []) as { id: number }[]).map((j) => j.id);
  if (!jobIds.length) return { ok: true, shifted: 0 };
  const { data: rows, error: rowError } = await supabase
    .from("production_rows")
    .select("job_id, row_no, payload")
    .in("job_id", jobIds)
    .eq("kind", "sheet_sync");
  if (rowError) return { ok: false, error: rowError.message };
  let shifted = 0;
  for (const row of (rows ?? []) as { job_id: number; row_no: number; payload: Record<string, string | number | null> | null }[]) {
    const payload = row.payload ?? {};
    const start = Number(payload["시작행"]);
    if (payload["탭"] !== removed.tab || !(start > removed.startRow)) continue;
    const { error: updateError } = await supabase
      .from("production_rows")
      .update({ payload: { ...payload, 시작행: start - removed.count } })
      .eq("job_id", row.job_id)
      .eq("row_no", row.row_no);
    if (updateError) return { ok: false, error: updateError.message };
    shifted++;
  }
  return { ok: true, shifted };
}

export async function fetchSheetSyncs(date: string): Promise<SheetSyncEntry[] | null> {
  try {
    const response = await fetch(`/api/sheet-sync?date=${encodeURIComponent(date)}&history=1`, { cache: "no-store" });
    const body = await response.json();
    return response.ok && body.ok ? (body.syncs as SheetSyncEntry[]) : null;
  } catch {
    return null;
  }
}

export async function postSheetUndo(id: number): Promise<{ ok: true; removed: number; warning?: string } | { ok: false; error: string }> {
  try {
    const response = await fetch("/api/sheet-sync/undo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    const body = await response.json();
    if (body && body.ok) return body;
    return { ok: false, error: body?.error || "되돌리지 못했습니다." };
  } catch {
    return { ok: false, error: "되돌리지 못했습니다. 인터넷 연결을 확인하세요." };
  }
}

export type SheetSyncResult =
  | { ok: true; tab: string | null; added: number; skipped: number; created?: boolean; warning?: string }
  | { ok: false; code: "not_configured" | "error"; error: string };

export async function postSheetSync(
  date: string,
  rows: LedgerRow[],
): Promise<SheetSyncResult> {
  try {
    const response = await fetch("/api/sheet-sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date, rows }),
    });
    const body = await response.json();
    if (body && typeof body.ok === "boolean") return body as SheetSyncResult;
    return { ok: false, code: "error", error: "응답을 읽지 못했습니다." };
  } catch {
    return { ok: false, code: "error", error: "인터넷 연결을 확인하세요." };
  }
}
