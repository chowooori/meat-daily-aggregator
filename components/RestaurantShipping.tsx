"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import * as XLSX from "xlsx";
import {
  applyRestaurantOrders,
  buildShippingWorkbook,
  cleanAliases,
  findRestaurant,
  ITEM_PRESETS,
  mergeProfiles,
  missingFields,
  profilesFromWorkbook,
  restaurantOrdersInSync,
  shippingFileName,
  shippingFromRestaurantOrders,
  type RestaurantOrderLine,
  type RestaurantProfile,
  type ShippingOrder,
} from "@/lib/restaurants/shipping";
import {
  fetchRestaurantProfiles,
  fetchShippingDates,
  fetchShippingOrders,
  postRestaurantProfiles,
  postShippingOrders,
} from "@/lib/supabase/saveProduction";

const EMPTY: RestaurantProfile = {
  name: "",
  phone: "",
  address: "",
  zip: "",
  note: "",
  depositor: "",
  aliases: [],
};

/** 식당 송장 탭: 그날 오더를 받아 택배 양식 엑셀로 내려받고, 거래처 식당 정보를 관리합니다. */
export function RestaurantShipping({
  reportDateStr,
  onPickDate,
  restaurantOrders,
  restaurantOrdersDirty,
  onProfilesSaved,
}: {
  reportDateStr: string;
  onPickDate: (date: string) => void;
  /** 입력 탭 식당 주문(이 날짜 저장본). */
  restaurantOrders: RestaurantOrderLine[];
  /** 입력 탭 식당 주문에 저장 안 한 변경이 있는지. */
  restaurantOrdersDirty: boolean;
  onProfilesSaved: (list: RestaurantProfile[]) => void;
}) {
  const [restaurants, setRestaurants] = useState<RestaurantProfile[]>([]);
  const [loadError, setLoadError] = useState("");
  const [loaded, setLoaded] = useState(false);
  // 아직 저장하지 않은 거래처 목록. 오더에도 바로 쓰입니다.
  const [draft, setDraft] = useState<RestaurantProfile[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchRestaurantProfiles().then((res) => {
      if (cancelled) return;
      if (res.ok) {
        setRestaurants(res.restaurants);
        onProfilesSaved(res.restaurants);
      }
      else setLoadError(res.error);
      setLoaded(true);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 식당 주문에 다르게 적힌 이름을 등록한 거래처의 "다른 이름"으로 바로 저장합니다. */
  const addAlias = async (alias: string, target: string) => {
    const apply = (list: RestaurantProfile[]) =>
      list.map((p) => (p.name === target ? { ...p, aliases: cleanAliases([...p.aliases, alias]) } : p));
    const saved = await postRestaurantProfiles(apply(restaurants));
    if (!saved.ok) {
      window.alert(`저장하지 못했습니다. ${saved.error}`);
      return;
    }
    setRestaurants(saved.restaurants);
    onProfilesSaved(saved.restaurants);
    if (draft) setDraft(apply(draft));
  };

  return (
    <>
      <OrderBoard
        reportDateStr={reportDateStr}
        restaurants={draft ?? restaurants}
        onPickDate={onPickDate}
        restaurantOrders={restaurantOrders}
        restaurantOrdersDirty={restaurantOrdersDirty}
        onAlias={(alias, target) => void addAlias(alias, target)}
      />
      <RestaurantManager
        restaurants={restaurants}
        draft={draft}
        setDraft={setDraft}
        loaded={loaded}
        loadError={loadError}
        onSaved={(list) => {
          setRestaurants(list);
          onProfilesSaved(list);
          setLoadError("");
        }}
      />
    </>
  );
}

type SaveState = { tone: "ok" | "busy" | "error"; text: string };

function hhmm(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ""
    : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function newId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function OrderBoard({
  reportDateStr,
  restaurants,
  onPickDate,
  restaurantOrders,
  restaurantOrdersDirty,
  onAlias,
}: {
  reportDateStr: string;
  restaurants: RestaurantProfile[];
  onPickDate: (date: string) => void;
  restaurantOrders: RestaurantOrderLine[];
  restaurantOrdersDirty: boolean;
  onAlias: (alias: string, target: string) => void;
}) {
  const [orders, setOrders] = useState<ShippingOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [saveState, setSaveState] = useState<SaveState>({ tone: "ok", text: "" });
  const [dates, setDates] = useState<Array<{ date: string; lines: number }>>([]);
  const [restaurant, setRestaurant] = useState("");
  const [item, setItem] = useState("");
  const [qty, setQty] = useState("1");
  const [editingId, setEditingId] = useState<string | null>(null);

  // 서버에 저장된 최신 상태. 저장은 한 번에 하나씩 차례로 보냅니다.
  const server = useRef<{ date: string; orders: ShippingOrder[]; jobId: number | null }>({
    date: reportDateStr,
    orders: [],
    jobId: null,
  });
  const queue = useRef<Promise<void>>(Promise.resolve());
  const pending = useRef(0);

  const refreshDates = () => {
    void fetchShippingDates().then((list) => {
      if (list) setDates(list);
    });
  };

  /** 서버에서 그 날짜 오더를 다시 읽습니다. 저장 중이면 저장 결과가 우선이라 건너뜁니다. */
  const load = (date: string) => {
    void fetchShippingOrders(date).then((res) => {
      if (server.current.date !== date || pending.current > 0) return;
      setLoading(false);
      if (!res.ok) {
        setSaveState({ tone: "error", text: `불러오지 못했습니다. ${res.error}` });
        return;
      }
      server.current = { date, orders: res.orders, jobId: res.jobId };
      setOrders(res.orders);
      setSaveState({ tone: "ok", text: res.savedAt ? `${hhmm(res.savedAt)} 저장본` : "" });
    });
  };

  // 날짜가 바뀌면 화면을 비우고(렌더 중 상태 맞추기) 그 날짜 오더를 서버에서 불러옵니다.
  const [shownDate, setShownDate] = useState(reportDateStr);
  if (shownDate !== reportDateStr) {
    setShownDate(reportDateStr);
    setOrders([]);
    setLoading(true);
    setSaveState({ tone: "ok", text: "" });
    setEditingId(null);
  }
  useEffect(() => {
    server.current = { date: reportDateStr, orders: [], jobId: null };
    load(reportDateStr);
    refreshDates();
    // 다른 PC에서 고친 내용을 보려고, 이 창으로 돌아올 때마다 다시 불러옵니다.
    const onFocus = () => load(reportDateStr);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [reportDateStr]);

  /** 오더를 바꾸고 바로 저장합니다. 다른 PC가 먼저 저장했으면 그 최신 오더에 같은 변경을 다시 얹습니다. */
  const change = (fn: (list: ShippingOrder[]) => ShippingOrder[]) => {
    const date = reportDateStr;
    setOrders((prev) => fn(prev));
    pending.current += 1;
    setSaveState({ tone: "busy", text: "저장 중…" });
    queue.current = queue.current.then(async () => {
      let base = server.current;
      let merged = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        const next = fn(base.orders);
        const res = await postShippingOrders(date, next, base.jobId);
        if (res.ok) {
          server.current = { date, orders: res.orders, jobId: res.jobId };
          pending.current -= 1;
          if (pending.current === 0 && server.current.date === date) {
            setOrders(res.orders);
            setSaveState({
              tone: "ok",
              text: merged
                ? `다른 PC에서 바뀐 내용과 합쳐 저장했습니다 (${hhmm(res.savedAt)})`
                : `저장됨 ${hhmm(res.savedAt)}`,
            });
          }
          refreshDates();
          return;
        }
        if (!res.conflict) break;
        base = { date, orders: res.orders, jobId: res.jobId };
        merged = true;
      }
      pending.current -= 1;
      setSaveState({ tone: "error", text: "저장하지 못했습니다. 새로고침 후 다시 넣어 주세요." });
      if (pending.current === 0) load(date);
    });
  };

  const qtyNum = Number(qty);
  const qtyValid = Number.isInteger(qtyNum) && qtyNum > 0;
  const picked = findRestaurant(restaurants, restaurant);
  const canAdd = restaurant.trim() !== "" && item.trim() !== "" && qtyValid && !loading;

  const reset = () => {
    setItem("");
    setQty("1");
    setEditingId(null);
  };

  const submit = () => {
    if (!canAdd) return;
    const next: ShippingOrder = {
      id: editingId ?? newId(),
      restaurant: picked?.name ?? restaurant.trim(),
      item: item.trim(),
      qty: qtyNum,
    };
    // 고치던 줄이 그 사이 다른 PC에서 지워졌으면 새 줄로 넣습니다.
    change((list) =>
      list.some((o) => o.id === next.id) ? list.map((o) => (o.id === next.id ? next : o)) : [...list, next],
    );
    reset();
  };

  const problems = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const o of orders) {
      if (seen.has(o.restaurant)) continue;
      seen.add(o.restaurant);
      const missing = missingFields(findRestaurant(restaurants, o.restaurant));
      if (missing.length) out.push(`${o.restaurant}: ${missing.join("·")} 없음`);
    }
    return out;
  }, [orders, restaurants]);

  const download = () => {
    const [y, m, d] = reportDateStr.split("-").map(Number);
    XLSX.writeFile(buildShippingWorkbook(orders, restaurants), shippingFileName(new Date(y, m - 1, d)));
  };

  const converted = useMemo(
    () => shippingFromRestaurantOrders(restaurantOrders, restaurants),
    [restaurantOrders, restaurants],
  );
  const imported = orders.filter((o) => o.src === "restaurant-order");
  const inSync = restaurantOrdersInSync(orders, converted.orders);

  const listId = "shipping-restaurant-names";
  const itemListId = "shipping-item-presets";
  const otherDates = dates.filter((d) => d.date !== reportDateStr).slice(0, 14);

  return (
    <section className="card" aria-labelledby="shipping-orders-title">
      <div className="sheet-head">
        <h2 id="shipping-orders-title">식당 오더</h2>
        <span className="caption">
          {reportDateStr} · {loading ? "불러오는 중…" : `${orders.length}줄`}
        </span>
      </div>
      <p className="hint" style={{ margin: "8px 0 12px" }}>
        위의 생산일자 기준으로 저장됩니다. 넣고 고치고 지울 때마다 바로 서버에 저장되어 다른 PC에서도
        같은 오더가 보입니다. 등록해 둔 전화번호·주소·우편번호·주의사항은 송장에 자동으로 들어갑니다.
      </p>

      {!loading && restaurantOrdersDirty && (
        <p className="caption" style={{ margin: "0 0 8px" }}>
          입력 탭 식당 주문에 저장 안 한 변경이 있습니다. 입력 탭에서 저장해야 여기로 가져올 수 있습니다.
        </p>
      )}
      {!loading && (converted.orders.length > 0 || imported.length > 0) &&
        (inSync ? (
          <p className="caption" style={{ margin: "0 0 12px" }}>
            ✓ 입력 탭 식당 주문 {converted.orders.length}줄과 맞춰져 있습니다.
          </p>
        ) : (
          <div className="import-box">
            <p style={{ margin: 0 }}>
              <strong>
                {converted.orders.length
                  ? `입력 탭 식당 주문에서 송장 ${converted.orders.length}줄을 가져올 수 있습니다.`
                  : `입력 탭 식당 주문이 비었는데, 전에 가져온 줄 ${imported.length}개가 남아 있습니다.`}
              </strong>{" "}
              <span className="caption">
                식당·품목별로 무게를 합쳐 한 상자로 넣습니다 (육회 1kg × 4 → 육회 4kg × 1). 직접 넣은 줄은 그대로
                둡니다.
                {converted.noName ? ` 식당 이름이 없는 ${converted.noName}줄은 뺍니다.` : ""}
              </span>
            </p>
            {converted.unmatched.map((name) => (
              <label key={name} className="manual-form" style={{ marginTop: 8 }}>
                <span className="status-error">&quot;{name}&quot;은(는) 등록한 거래처 중 어디인가요?</span>
                <select
                  defaultValue=""
                  onChange={(e) => {
                    if (e.target.value) onAlias(name, e.target.value);
                  }}
                >
                  <option value="">거래처 고르기</option>
                  {restaurants.map((r) => (
                    <option key={r.name} value={r.name}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </label>
            ))}
            <div className="actions" style={{ marginTop: 8 }}>
              <button
                type="button"
                className="primary-button"
                style={{ marginTop: 0 }}
                onClick={() => change((list) => applyRestaurantOrders(list, converted.orders))}
              >
                {converted.orders.length ? (imported.length ? "다시 가져오기" : "가져오기") : "가져온 줄 지우기"}
              </button>
            </div>
          </div>
        ))}

      {otherDates.length > 0 && (
        <div className="chip-row" aria-label="오더가 있는 다른 날짜" style={{ margin: "0 0 12px" }}>
          <span className="caption" style={{ alignSelf: "center" }}>
            오더 있는 날짜
          </span>
          {otherDates.map((d) => (
            <button key={d.date} type="button" className="chip" onClick={() => onPickDate(d.date)}>
              {d.date.slice(5).replace("-", "/")} · {d.lines}줄
            </button>
          ))}
        </div>
      )}

      <form
        className="manual-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <label className="manual-memo">
          <span className="sr-only">식당</span>
          <input
            value={restaurant}
            placeholder="식당 이름"
            list={listId}
            autoComplete="off"
            onChange={(e) => setRestaurant(e.target.value)}
          />
          <datalist id={listId}>
            {restaurants.map((r) => (
              <option key={r.name} value={r.name} />
            ))}
          </datalist>
        </label>
        <label className="manual-memo">
          <span className="sr-only">품목</span>
          <input
            value={item}
            placeholder="품목 (예: 육회 4kg)"
            list={itemListId}
            autoComplete="off"
            onChange={(e) => setItem(e.target.value)}
          />
          <datalist id={itemListId}>
            {ITEM_PRESETS.map((p) => (
              <option key={p} value={p} />
            ))}
          </datalist>
        </label>
        <span aria-hidden="true">×</span>
        <label>
          <span className="sr-only">수량</span>
          <input
            type="number"
            min={1}
            step={1}
            inputMode="numeric"
            value={qty}
            onChange={(e) => setQty(e.target.value)}
            className="manual-qty"
            aria-invalid={!qtyValid}
          />
        </label>
        <button type="submit" className="primary-button" style={{ marginTop: 0 }} disabled={!canAdd}>
          {editingId ? "고치기" : "추가"}
        </button>
        {editingId && (
          <button type="button" className="ghost-button" onClick={reset}>
            취소
          </button>
        )}
      </form>

      <div className="chip-row" aria-label="자주 쓰는 품목">
        {ITEM_PRESETS.map((p) => (
          <button
            key={p}
            type="button"
            className={item === p ? "chip is-active" : "chip"}
            onClick={() => setItem(p)}
          >
            {p}
          </button>
        ))}
      </div>

      {restaurant.trim() && (
        <p className="caption" style={{ marginTop: 8 }}>
          {picked ? (
            <>
              {picked.phone || "전화번호 없음"} · {picked.address || "주소 없음"} ({picked.zip || "우편번호 없음"})
              {picked.note ? <strong className="note-text"> · 주의: {picked.note}</strong> : null}
              {picked.depositor ? <> · 입금자 {picked.depositor}</> : null}
            </>
          ) : (
            <span className="status-error">등록되지 않은 식당입니다. 아래 &quot;거래처 식당 관리&quot;에서 먼저 등록하세요.</span>
          )}
        </p>
      )}

      {loading ? (
        <p className="file-name">오더를 불러오는 중…</p>
      ) : orders.length ? (
        <ul className="upload-list" aria-label="오더 목록" style={{ marginTop: 12 }}>
          {orders.map((o) => {
            const p = findRestaurant(restaurants, o.restaurant);
            return (
              <li key={o.id} className={o.id === editingId ? "is-editing" : undefined}>
                <button
                  type="button"
                  className="manual-line"
                  aria-label={`${o.restaurant} ${o.item} 고치기`}
                  onClick={() => {
                    setRestaurant(o.restaurant);
                    setItem(o.item);
                    setQty(String(o.qty));
                    setEditingId(o.id);
                  }}
                >
                  <strong>{p?.name ?? o.restaurant}</strong> {o.item} × {o.qty}
                  {o.src === "restaurant-order" ? <span className="caption"> · 식당 주문</span> : null}
                  {p?.note ? <span className="note-text"> · {p.note}</span> : null}
                  {p?.depositor ? <span className="caption"> · 입금자 {p.depositor}</span> : null}
                </button>
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    change((list) => list.filter((x) => x.id !== o.id));
                    if (editingId === o.id) reset();
                  }}
                >
                  지우기
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="file-name">이 날짜에 받은 오더가 없습니다.</p>
      )}

      {problems.length > 0 && (
        <p className="status-error" role="alert" style={{ margin: "12px 0 0" }}>
          송장에 빈칸이 생깁니다 — {problems.join(" / ")}
        </p>
      )}

      <div className="actions" style={{ marginTop: 12, alignItems: "center" }}>
        <button
          type="button"
          className="primary-button"
          style={{ marginTop: 0 }}
          onClick={download}
          disabled={!orders.length || saveState.tone === "busy"}
        >
          택배 양식 엑셀 내려받기
        </button>
        <button type="button" className="ghost-button" onClick={() => {
            setLoading(true);
            load(reportDateStr);
          }} disabled={saveState.tone === "busy"}>
          새로고침
        </button>
        {orders.length > 0 && (
          <button
            type="button"
            className="link-button"
            onClick={() => {
              if (window.confirm(`${reportDateStr} 오더 ${orders.length}줄을 모두 지울까요? 다른 PC에서도 지워집니다.`)) {
                const ids = new Set(orders.map((o) => o.id));
                change((list) => list.filter((o) => !ids.has(o.id)));
                reset();
              }
            }}
          >
            오더 모두 지우기
          </button>
        )}
        <span className={saveState.tone === "error" ? "status-error" : "caption"} aria-live="polite">
          {saveState.text}
        </span>
      </div>
    </section>
  );
}

function RestaurantManager({
  restaurants,
  draft,
  setDraft,
  loaded,
  loadError,
  onSaved,
}: {
  restaurants: RestaurantProfile[];
  draft: RestaurantProfile[] | null;
  setDraft: (draft: RestaurantProfile[] | null) => void;
  loaded: boolean;
  loadError: string;
  onSaved: (list: RestaurantProfile[]) => void;
}) {
  const [form, setForm] = useState<RestaurantProfile>(EMPTY);
  const [aliasText, setAliasText] = useState("");
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [query, setQuery] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  const list = draft ?? restaurants;
  const dirty = draft !== null;
  const compact = (s: string) => s.replace(/\s+/g, "");

  const resetForm = () => {
    setForm(EMPTY);
    setAliasText("");
    setEditingIndex(null);
  };

  const submit = () => {
    const name = form.name.trim();
    if (!name) return;
    if (list.some((r, idx) => idx !== editingIndex && compact(r.name) === compact(name))) {
      setMessage(`"${name}"은(는) 이미 목록에 있습니다. 목록에서 눌러 고치세요.`);
      return;
    }
    const item = { ...form, name, aliases: cleanAliases(aliasText) };
    setDraft(editingIndex === null ? [...list, item] : list.map((r, idx) => (idx === editingIndex ? item : r)));
    setMessage("");
    resetForm();
  };

  const save = async () => {
    if (!dirty || saving) return;
    setSaving(true);
    setMessage("");
    const saved = await postRestaurantProfiles(list);
    setSaving(false);
    if (saved.ok) {
      onSaved(saved.restaurants);
      setDraft(null);
      setMessage(`거래처 ${saved.restaurants.length}곳을 저장했습니다.`);
    } else {
      setMessage(`저장하지 못했습니다. ${saved.error}`);
    }
  };

  const importFile = async (file: File) => {
    try {
      const incoming = profilesFromWorkbook(await file.arrayBuffer());
      if (!incoming.length) {
        setMessage(`${file.name}에서 "받는분성명" 머리글을 찾지 못했습니다.`);
        return;
      }
      setDraft(mergeProfiles(list, incoming));
      setMessage(`${file.name}에서 ${incoming.length}곳을 불러왔습니다. 확인 후 "거래처 저장"을 누르세요.`);
    } catch {
      setMessage(`${file.name}을(를) 읽지 못했습니다.`);
    }
  };

  const field = (key: keyof RestaurantProfile, placeholder: string, className = "manual-memo") => (
    <label className={className}>
      <span className="sr-only">{placeholder}</span>
      <input
        value={form[key]}
        placeholder={placeholder}
        onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))}
      />
    </label>
  );

  const shown = list
    .map((r, idx) => ({ r, idx }))
    .filter(({ r }) => !query.trim() || compact(r.name).includes(compact(query)));

  return (
    <section className="card" aria-labelledby="restaurant-manager-title">
      <div className="sheet-head">
        <h2 id="restaurant-manager-title">거래처 식당 관리</h2>
        <span className="caption">{list.length}곳</span>
      </div>
      <p className="hint" style={{ margin: "8px 0 12px" }}>
        식당 정보를 한 번 등록하면 오더 때 자동으로 채워집니다. 주의사항은 송장의 배송메세지1에 들어가고,
        입금자명은 화면에서만 보입니다. 구글 시트 &quot;식당자료&quot;를 엑셀로 내려받아 한 번에 불러올 수도
        있습니다.
      </p>
      {loadError && (
        <p className="status-error" role="alert" style={{ margin: "0 0 12px" }}>
          거래처 목록을 불러오지 못했습니다. {loadError}
        </p>
      )}

      <form
        className="manual-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {field("name", "식당 이름 (받는분성명)")}
        {field("phone", "전화번호")}
        {field("zip", "우편번호", "")}
        <label className="manual-memo wide-field">
          <span className="sr-only">주소</span>
          <input
            value={form.address}
            placeholder="주소 (전체)"
            onChange={(e) => setForm((f) => ({ ...f, address: e.target.value }))}
          />
        </label>
        {field("note", "주의사항 (예: 얼음팩 많이)")}
        {field("depositor", "입금자명")}
        <label className="manual-memo">
          <span className="sr-only">다른 이름</span>
          <input
            value={aliasText}
            placeholder="다른 이름 (예: 캥맥, 쉼표로 구분)"
            onChange={(e) => setAliasText(e.target.value)}
          />
        </label>
        <button type="submit" className="primary-button" style={{ marginTop: 0 }} disabled={!form.name.trim()}>
          {editingIndex === null ? "추가" : "고치기"}
        </button>
        {editingIndex !== null && (
          <button type="button" className="ghost-button" onClick={resetForm}>
            취소
          </button>
        )}
      </form>

      <div className="actions" style={{ marginTop: 12, alignItems: "center" }}>
        <button type="button" className="ghost-button" onClick={() => fileRef.current?.click()}>
          엑셀에서 불러오기
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".xlsx,.xls,.csv"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void importFile(file);
            e.target.value = "";
          }}
        />
        {list.length > 8 && (
          <label className="manual-form" style={{ margin: 0 }}>
            <span className="sr-only">식당 찾기</span>
            <input value={query} placeholder="식당 찾기" onChange={(e) => setQuery(e.target.value)} />
          </label>
        )}
      </div>

      {!loaded ? (
        <p className="file-name">거래처 목록을 불러오는 중…</p>
      ) : list.length ? (
        <ul className="upload-list" aria-label="거래처 식당 목록" style={{ marginTop: 12 }}>
          {shown.map(({ r, idx }) => {
            const missing = missingFields(r);
            return (
              <li key={`${r.name}-${idx}`} className={idx === editingIndex ? "is-editing" : undefined}>
                <button
                  type="button"
                  className="manual-line"
                  aria-label={`${r.name} 고치기`}
                  onClick={() => {
                    setForm(r);
                    setAliasText(r.aliases.join(", "));
                    setEditingIndex(idx);
                  }}
                >
                  <strong>{r.name}</strong>
                  <span className="caption">
                    {" "}
                    · {r.phone || "전화 없음"} · {r.address || "주소 없음"} {r.zip ? `(${r.zip})` : ""}
                  </span>
                  {r.note ? <span className="note-text"> · {r.note}</span> : null}
                  {r.depositor ? <span className="caption"> · 입금자 {r.depositor}</span> : null}
                  {r.aliases.length ? <span className="caption"> · 다른 이름 {r.aliases.join(", ")}</span> : null}
                  {missing.length ? <span className="status-error"> · {missing.join("·")} 없음</span> : null}
                </button>
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    setDraft(list.filter((_, i) => i !== idx));
                    if (editingIndex === idx) resetForm();
                  }}
                >
                  지우기
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="file-name">등록한 거래처가 없습니다.</p>
      )}

      <div className="actions" style={{ marginTop: 12, alignItems: "center" }}>
        <button type="button" className="ghost-button" onClick={() => void save()} disabled={!dirty || saving}>
          {saving ? "저장 중…" : dirty ? "거래처 저장" : "저장됨"}
        </button>
        {dirty && (
          <button type="button" className="link-button" onClick={() => setDraft(null)}>
            바꾼 내용 되돌리기
          </button>
        )}
        <span className="caption" aria-live="polite">
          {message}
        </span>
      </div>
    </section>
  );
}
