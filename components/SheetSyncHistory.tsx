"use client";

import { useEffect, useState } from "react";
import { fetchSheetSyncs, postSheetUndo, type SheetSyncEntry } from "@/lib/supabase/saveProduction";

function timeText(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 이 날짜에 구글 시트에 넣은 묶음과 되돌리기 버튼. */
export function SheetSyncHistory({ date, reloadKey }: { date: string; reloadKey: number }) {
  const [syncs, setSyncs] = useState<SheetSyncEntry[] | null>(null);
  const [loadedFor, setLoadedFor] = useState("");
  const [confirmId, setConfirmId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [localKey, setLocalKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void fetchSheetSyncs(date).then((list) => {
      if (cancelled) return;
      setSyncs(list);
      setLoadedFor(date);
    });
    return () => {
      cancelled = true;
    };
  }, [date, reloadKey, localKey]);

  const current = loadedFor === date ? syncs : null;
  if (!current?.length && !note) return null;

  const undo = async (entry: SheetSyncEntry) => {
    setBusy(true);
    setNote("");
    const result = await postSheetUndo(entry.id);
    setBusy(false);
    setConfirmId(null);
    setNote(
      result.ok
        ? [`"${entry.tab}" 탭에서 ${result.removed}줄을 지웠습니다. 맞는 파일로 다시 저장하면 다시 들어갑니다.`, result.warning ?? ""]
            .filter(Boolean)
            .join(" ")
        : result.error,
    );
    setLocalKey((k) => k + 1);
  };

  return (
    <div className="sheet-sync">
      {!!current?.length && (
        <>
          <p className="caption">구글 시트에 넣은 기록</p>
          <ul>
            {current.map((entry) => (
              <li key={entry.id}>
                <span>
                  {timeText(entry.createdAt)} · {entry.tab} {entry.startRow}~{entry.startRow + entry.count - 1}행 ·{" "}
                  {entry.count}줄
                </span>
                {confirmId === entry.id ? (
                  <span className="sheet-sync-confirm">
                    시트에서 이 {entry.count}줄을 지울까요?
                    <button type="button" className="ghost-button danger" disabled={busy} onClick={() => void undo(entry)}>
                      {busy ? "지우는 중…" : "지우기"}
                    </button>
                    <button type="button" className="ghost-button" disabled={busy} onClick={() => setConfirmId(null)}>
                      취소
                    </button>
                  </span>
                ) : (
                  <button type="button" className="ghost-button" onClick={() => setConfirmId(entry.id)}>
                    되돌리기
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {note && (
        <p className="caption" aria-live="polite">
          {note}
        </p>
      )}
    </div>
  );
}
