/** 식당 송장: 거래처 식당 정보를 등록해 두고, 그날 오더를 택배 양식(대한 양식) 엑셀로 만듭니다. */

import * as XLSX from "xlsx";

/** 등록해 두는 거래처 식당 한 곳. */
export type RestaurantProfile = {
  /** 받는분성명으로 들어가는 식당 이름. */
  name: string;
  phone: string;
  address: string;
  zip: string;
  /** 주의사항. 송장의 배송메세지1에 들어갑니다. */
  note: string;
  /** 입금자명. 송장에는 넣지 않고 화면에서만 봅니다. */
  depositor: string;
  /** 식당 주문에 다르게 적힌 이름(예: 캥맥). 이 이름도 이 식당으로 봅니다. */
  aliases: string[];
};

/** 그날 받은 오더 한 줄. */
export type ShippingOrder = {
  id: string;
  restaurant: string;
  item: string;
  qty: number;
  /** "restaurant-order"면 입력 탭 식당 주문에서 가져온 줄입니다. 다시 가져오면 바뀝니다. */
  src?: "restaurant-order";
};

/** 저장 전에 오더를 정리합니다: 식당·품목이 비었거나 수량이 1~9999 정수가 아니면 뺍니다. */
export function cleanShippingOrders(input: unknown): ShippingOrder[] {
  if (!Array.isArray(input)) return [];
  const out: ShippingOrder[] = [];
  const ids = new Set<string>();
  for (const raw of input.slice(0, 500)) {
    const o = (raw ?? {}) as Partial<Record<keyof ShippingOrder, unknown>>;
    const restaurant = text(o.restaurant, 50);
    const item = text(o.item, 60);
    const qty = Number(o.qty);
    if (!restaurant || !item || !Number.isInteger(qty) || qty < 1 || qty > 9999) continue;
    let id = text(o.id, 40) || `${out.length + 1}`;
    while (ids.has(id)) id = `${id}-1`;
    ids.add(id);
    out.push(o.src === "restaurant-order" ? { id, restaurant, item, qty, src: o.src } : { id, restaurant, item, qty });
  }
  return out;
}

/** 자주 나가는 품목. 목록에 없으면 직접 적습니다. */
export const ITEM_PRESETS: readonly string[] = [
  "육회 2kg",
  "육회 4kg",
  "육회 7kg",
  "육사시미 덩어리 1kg",
  "육사시미 덩어리 2kg",
  "육사시미 덩어리 5kg",
];

/** 택배 양식(대한 양식) 칸 순서. */
export const SHIPPING_HEADERS = [
  "받는분성명",
  "내품명",
  "내품수량",
  "받는분전화번호",
  "받는분주소(전체, 분할)",
  "받는분우편번호",
  "배송메세지1",
  "발송업체명",
  "업체요청 메시지",
] as const;

const compact = (text: unknown) => String(text ?? "").replace(/\s+/g, "");
const text = (value: unknown, max: number) => String(value ?? "").trim().slice(0, max);

/** 우편번호는 숫자만 남기고, 엑셀이 앞자리 0을 떼어 4자리가 되었으면 다시 붙입니다. */
export function cleanZip(value: unknown): string {
  const digits = String(value ?? "").replace(/\D/g, "").slice(0, 5);
  return digits.length === 4 ? `0${digits}` : digits;
}

/** 저장 전에 식당 목록을 정리합니다: 앞뒤 공백 제거, 빈 이름 제외, 같은 이름(공백 무시)은 처음 것만. */
export function cleanAliases(input: unknown): string[] {
  const list = Array.isArray(input) ? input : String(input ?? "").split(/[,，\n]/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list.slice(0, 20)) {
    const alias = text(raw, 50);
    if (!compact(alias) || seen.has(compact(alias))) continue;
    seen.add(compact(alias));
    out.push(alias);
  }
  return out;
}

export function cleanRestaurantProfiles(input: unknown): RestaurantProfile[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: RestaurantProfile[] = [];
  for (const raw of input.slice(0, 500)) {
    const item = (raw ?? {}) as Partial<Record<keyof RestaurantProfile, unknown>>;
    const name = text(item.name, 50);
    const key = compact(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      name,
      phone: text(item.phone, 30),
      address: text(item.address, 200),
      zip: cleanZip(item.zip),
      note: text(item.note, 100),
      depositor: text(item.depositor, 50),
      aliases: cleanAliases(item.aliases).filter((a) => compact(a) !== key),
    });
  }
  return out;
}

export function findRestaurant(
  profiles: readonly RestaurantProfile[],
  name: string,
): RestaurantProfile | undefined {
  const key = compact(name);
  if (!key) return undefined;
  return (
    profiles.find((p) => compact(p.name) === key) ??
    profiles.find((p) => p.aliases.some((a) => compact(a) === key))
  );
}

/** 송장을 만들기 전에 채워야 할 칸. 빈 배열이면 바로 내려받을 수 있습니다. */
export function missingFields(profile: RestaurantProfile | undefined): string[] {
  if (!profile) return ["식당 등록"];
  const missing: string[] = [];
  if (!profile.phone) missing.push("전화번호");
  if (!profile.address) missing.push("주소");
  if (!profile.zip) missing.push("우편번호");
  return missing;
}

/** 오더를 택배 양식 줄로 바꿉니다. 오더 순서를 지키고, 같은 식당·같은 품목은 수량을 합칩니다. */
export function buildShippingRows(
  orders: readonly ShippingOrder[],
  profiles: readonly RestaurantProfile[],
): (string | number)[][] {
  const merged = new Map<string, { restaurant: string; item: string; qty: number }>();
  for (const order of orders) {
    const item = order.item.trim();
    if (!item || !(order.qty > 0)) continue;
    const key = `${compact(order.restaurant)}|${compact(item)}`;
    const prev = merged.get(key);
    if (prev) prev.qty += order.qty;
    else merged.set(key, { restaurant: order.restaurant, item, qty: order.qty });
  }
  return [...merged.values()].map(({ restaurant, item, qty }) => {
    const p = findRestaurant(profiles, restaurant);
    return [p?.name ?? restaurant, item, qty, p?.phone ?? "", p?.address ?? "", p?.zip ?? "", p?.note ?? "", "", ""];
  });
}

/** 택배 양식 엑셀. 우편번호·전화번호는 글자로 넣어 앞자리 0이 남게 합니다. */
export function buildShippingWorkbook(
  orders: readonly ShippingOrder[],
  profiles: readonly RestaurantProfile[],
): XLSX.WorkBook {
  const aoa: (string | number)[][] = [[...SHIPPING_HEADERS], ...buildShippingRows(orders, profiles)];
  const sheet = XLSX.utils.aoa_to_sheet(aoa);
  for (let r = 1; r < aoa.length; r++) {
    for (const c of [3, 5]) {
      const cell = sheet[XLSX.utils.encode_cell({ r, c })];
      if (cell) {
        cell.t = "s";
        cell.v = String(cell.v);
        cell.z = "@";
      }
    }
  }
  sheet["!cols"] = [14, 22, 8, 15, 50, 9, 24, 10, 14].map((wch) => ({ wch }));
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, "Sheet1");
  return book;
}

export function shippingFileName(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `식당_택배양식_${y}${m}${d}.xlsx`;
}

/** 머리글 이름으로 칸을 찾습니다. 구글 시트 "가게리스트"와 대한 양식 머리글을 모두 받습니다. */
const IMPORT_COLUMNS: Record<Exclude<keyof RestaurantProfile, "aliases">, string[]> = {
  name: ["받는분성명", "식당", "식당이름", "상호"],
  phone: ["받는분전화번호", "전화번호", "연락처"],
  address: ["받는분주소(전체,분할)", "받는분주소", "주소"],
  zip: ["받는분우편번호", "우편번호"],
  note: ["주의사항", "배송메세지1"],
  depositor: ["입금자명", "입금자"],
};

/** 엑셀 시트 한 장(첫 줄이 머리글)에서 식당 목록을 읽습니다. 머리글을 못 찾으면 빈 배열입니다. */
export function profilesFromMatrix(matrix: unknown[][]): RestaurantProfile[] {
  const headerIdx = matrix.findIndex((row) =>
    (row ?? []).some((cell) => IMPORT_COLUMNS.name.includes(compact(cell))),
  );
  if (headerIdx < 0) return [];
  const header = (matrix[headerIdx] ?? []).map(compact);
  const col = Object.fromEntries(
    (Object.keys(IMPORT_COLUMNS) as (keyof typeof IMPORT_COLUMNS)[]).map((field) => [
      field,
      header.findIndex((h) => IMPORT_COLUMNS[field].includes(h)),
    ]),
  ) as Record<keyof typeof IMPORT_COLUMNS, number>;
  const pick = (row: unknown[], field: keyof typeof IMPORT_COLUMNS) =>
    col[field] >= 0 ? row[col[field]] : "";
  return cleanRestaurantProfiles(
    matrix.slice(headerIdx + 1).map((row) => ({
      name: pick(row ?? [], "name"),
      phone: pick(row ?? [], "phone"),
      address: pick(row ?? [], "address"),
      zip: pick(row ?? [], "zip"),
      note: pick(row ?? [], "note"),
      depositor: pick(row ?? [], "depositor"),
      aliases: [],
    })),
  );
}

/** 엑셀 파일에서 식당 목록을 읽습니다. 식당 이름 머리글이 있는 첫 시트를 씁니다. */
export function profilesFromWorkbook(bytes: ArrayBuffer): RestaurantProfile[] {
  const book = XLSX.read(bytes, { type: "array" });
  for (const name of book.SheetNames) {
    const matrix = XLSX.utils.sheet_to_json<unknown[]>(book.Sheets[name], {
      header: 1,
      raw: false,
      defval: "",
    });
    const profiles = profilesFromMatrix(matrix);
    if (profiles.length) return profiles;
  }
  return [];
}

/** 불러온 목록을 기존 목록에 합칩니다. 같은 이름이면 불러온 값 중 비어 있지 않은 칸만 덮어씁니다. */
export function mergeProfiles(
  current: readonly RestaurantProfile[],
  incoming: readonly RestaurantProfile[],
): RestaurantProfile[] {
  const out = current.map((p) => ({ ...p }));
  for (const next of incoming) {
    const existing = out.find((p) => compact(p.name) === compact(next.name));
    if (!existing) {
      out.push({ ...next });
      continue;
    }
    for (const field of ["phone", "address", "zip", "note", "depositor"] as const) {
      if (next[field]) existing[field] = next[field];
    }
    existing.aliases = cleanAliases([...existing.aliases, ...next.aliases]);
  }
  return out;
}

/** 입력 탭 식당 주문 한 줄(저장본): 품목·용량·개수·식당 이름. */
export type RestaurantOrderLine = { product: string; size: string; qty: number; memo: string };

function grams(size: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(kg|g)$/i.exec(size.trim());
  if (!m) return 0;
  return Math.round(Number(m[1]) * (m[2].toLowerCase() === "kg" ? 1000 : 1));
}

function weightLabel(g: number): string {
  if (g < 1000) return `${g}g`;
  const kg = Math.round((g / 1000) * 100) / 100;
  return `${kg}kg`;
}

/**
 * 식당 주문을 송장 줄로 바꿉니다. 식당·품목마다 무게를 합쳐 한 상자로 봅니다
 * (육회 1kg × 4 → 육회 4kg × 1). 식당 이름은 등록한 거래처 이름(다른 이름 포함)으로 맞춥니다.
 */
export function shippingFromRestaurantOrders(
  lines: readonly RestaurantOrderLine[],
  profiles: readonly RestaurantProfile[],
): { orders: ShippingOrder[]; unmatched: string[]; noName: number } {
  const groups = new Map<string, { restaurant: string; product: string; g: number; size: string; qty: number }>();
  const unmatched: string[] = [];
  let noName = 0;
  for (const line of lines) {
    if (!(line.qty > 0)) continue;
    const memo = line.memo.trim();
    if (!memo) {
      noName += 1;
      continue;
    }
    const profile = findRestaurant(profiles, memo);
    if (!profile && !unmatched.some((u) => compact(u) === compact(memo))) unmatched.push(memo);
    const restaurant = profile?.name ?? memo;
    const g = grams(line.size);
    const key = g ? `${compact(restaurant)}|${compact(line.product)}` : `${compact(restaurant)}|${compact(line.product)}|${compact(line.size)}`;
    const prev = groups.get(key);
    if (prev) {
      prev.g += g * line.qty;
      prev.qty += line.qty;
    } else {
      groups.set(key, { restaurant, product: line.product.trim(), g: g * line.qty, size: line.size.trim(), qty: line.qty });
    }
  }
  const orders = [...groups.values()].map((x) => {
    const item = x.g ? `${x.product} ${weightLabel(x.g)}` : `${x.product} ${x.size}`.trim();
    return {
      id: `ro-${compact(x.restaurant)}-${compact(item)}`,
      restaurant: x.restaurant,
      item,
      qty: x.g ? 1 : x.qty,
      src: "restaurant-order" as const,
    };
  });
  return { orders, unmatched, noName };
}

const orderSig = (list: readonly ShippingOrder[]) =>
  list
    .map((o) => `${compact(o.restaurant)}|${compact(o.item)}|${o.qty}`)
    .sort()
    .join("\n");

/** 송장에 들어 있는 "식당 주문에서 가져온 줄"이 지금 식당 주문과 같은지. */
export function restaurantOrdersInSync(
  current: readonly ShippingOrder[],
  converted: readonly ShippingOrder[],
): boolean {
  return orderSig(current.filter((o) => o.src === "restaurant-order")) === orderSig(converted);
}

/** 가져오기: 전에 가져온 줄은 빼고 새로 바꾼 줄을 넣습니다. 직접 넣은 줄은 그대로 둡니다. */
export function applyRestaurantOrders(
  current: readonly ShippingOrder[],
  converted: readonly ShippingOrder[],
): ShippingOrder[] {
  return [...current.filter((o) => o.src !== "restaurant-order"), ...converted];
}
