"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import * as XLSX from "xlsx";
import {
  buildShippingWorkbook,
  findRestaurant,
  ITEM_PRESETS,
  mergeProfiles,
  missingFields,
  profilesFromWorkbook,
  shippingFileName,
  type RestaurantProfile,
  type ShippingOrder,
} from "@/lib/restaurants/shipping";
import { fetchRestaurantProfiles, postRestaurantProfiles } from "@/lib/supabase/saveProduction";

const EMPTY: RestaurantProfile = { name: "", phone: "", address: "", zip: "", note: "", depositor: "" };
const ordersKey = (date: string) => `restaurant-shipping-orders:${date}`;

function readOrders(date: string): ShippingOrder[] {
  try {
    const raw = window.localStorage.getItem(ordersKey(date));
    const parsed = raw ? (JSON.parse(raw) as ShippingOrder[]) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** 식당 송장 탭: 그날 오더를 받아 택배 양식 엑셀로 내려받고, 거래처 식당 정보를 관리합니다. */
export function RestaurantShipping({ reportDateStr }: { reportDateStr: string }) {
  const [restaurants, setRestaurants] = useState<RestaurantProfile[]>([]);
  const [loadError, setLoadError] = useState("");
  const [loaded, setLoaded] = useState(false);
  // 아직 저장하지 않은 거래처 목록. 오더에도 바로 쓰입니다.
  const [draft, setDraft] = useState<RestaurantProfile[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchRestaurantProfiles().then((res) => {
      if (cancelled) return;
      if (res.ok) setRestaurants(res.restaurants);
      else setLoadError(res.error);
      setLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <>
      <OrderBoard reportDateStr={reportDateStr} restaurants={draft ?? restaurants} />
      <RestaurantManager
        restaurants={restaurants}
        draft={draft}
        setDraft={setDraft}
        loaded={loaded}
        loadError={loadError}
        onSaved={(list) => {
          setRestaurants(list);
          setLoadError("");
        }}
      />
    </>
  );
}

function OrderBoard({
  reportDateStr,
  restaurants,
}: {
  reportDateStr: string;
  restaurants: RestaurantProfile[];
}) {
  const [orders, setOrders] = useState<ShippingOrder[]>([]);
  const [storedDate, setStoredDate] = useState<string | null>(null);
  const [restaurant, setRestaurant] = useState("");
  const [item, setItem] = useState("");
  const [qty, setQty] = useState("1");
  const [editingId, setEditingId] = useState<string | null>(null);

  // 오더는 날짜별로 이 브라우저에 남겨 둡니다. 새로고침해도 사라지지 않습니다.
  // 날짜가 바뀌면 그 날짜의 오더를 읽어 옵니다(렌더 중 상태 맞추기).
  if (storedDate !== reportDateStr) {
    setStoredDate(reportDateStr);
    setOrders(readOrders(reportDateStr));
  }

  useEffect(() => {
    if (storedDate !== reportDateStr) return;
    if (orders.length) window.localStorage.setItem(ordersKey(reportDateStr), JSON.stringify(orders));
    else window.localStorage.removeItem(ordersKey(reportDateStr));
  }, [orders, storedDate, reportDateStr]);

  const qtyNum = Number(qty);
  const qtyValid = Number.isInteger(qtyNum) && qtyNum > 0;
  const picked = findRestaurant(restaurants, restaurant);
  const canAdd = restaurant.trim() !== "" && item.trim() !== "" && qtyValid;

  const reset = () => {
    setItem("");
    setQty("1");
    setEditingId(null);
  };

  const submit = () => {
    if (!canAdd) return;
    const next: ShippingOrder = {
      id: editingId ?? `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      restaurant: picked?.name ?? restaurant.trim(),
      item: item.trim(),
      qty: qtyNum,
    };
    setOrders((prev) => (editingId ? prev.map((o) => (o.id === editingId ? next : o)) : [...prev, next]));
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

  const listId = "shipping-restaurant-names";
  const itemListId = "shipping-item-presets";

  return (
    <section className="card" aria-labelledby="shipping-orders-title">
      <div className="sheet-head">
        <h2 id="shipping-orders-title">오늘 식당 오더</h2>
        <span className="caption">
          {reportDateStr} · {orders.length}줄
        </span>
      </div>
      <p className="hint" style={{ margin: "8px 0 12px" }}>
        식당을 고르고 품목·수량을 넣으면 등록해 둔 전화번호·주소·우편번호·주의사항이 송장에 자동으로
        들어갑니다. 오더는 이 PC 브라우저에 날짜별로 남습니다.
      </p>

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

      {orders.length ? (
        <ul className="upload-list" aria-label="오늘 오더" style={{ marginTop: 12 }}>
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
                  <strong>{o.restaurant}</strong> {o.item} × {o.qty}
                  {p?.note ? <span className="note-text"> · {p.note}</span> : null}
                  {p?.depositor ? <span className="caption"> · 입금자 {p.depositor}</span> : null}
                </button>
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    setOrders((prev) => prev.filter((x) => x.id !== o.id));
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
        <p className="file-name">아직 받은 오더가 없습니다.</p>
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
          disabled={!orders.length}
        >
          택배 양식 엑셀 내려받기
        </button>
        {orders.length > 0 && (
          <button
            type="button"
            className="link-button"
            onClick={() => {
              if (window.confirm(`${reportDateStr} 오더 ${orders.length}줄을 모두 지울까요?`)) {
                setOrders([]);
                reset();
              }
            }}
          >
            오더 모두 지우기
          </button>
        )}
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
    setEditingIndex(null);
  };

  const submit = () => {
    const name = form.name.trim();
    if (!name) return;
    if (list.some((r, idx) => idx !== editingIndex && compact(r.name) === compact(name))) {
      setMessage(`"${name}"은(는) 이미 목록에 있습니다. 목록에서 눌러 고치세요.`);
      return;
    }
    const item = { ...form, name };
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
