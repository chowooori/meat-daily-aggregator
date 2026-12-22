import { NextResponse } from "next/server";
import { googleSheetsApi, sheetsConfig } from "@/lib/sheets/googleSheets";
import { undoLedger } from "@/lib/sheets/salesLedger";
import { loadSheetSync, markSheetSyncUndone, shiftLaterSheetSyncs } from "@/lib/supabase/saveProduction";
import { getSupabaseServerClient } from "@/lib/supabase/server";

/** 시트에 넣은 한 묶음을 되돌립니다. 그 줄들이 넣었을 때 그대로일 때만 지웁니다. */
export async function POST(request: Request) {
  let body: { id?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: "잘못된 요청입니다." }, { status: 400 });
  }
  const id = Number(body?.id);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ ok: false, error: "잘못된 요청입니다." }, { status: 400 });
  }
  const cfg = sheetsConfig();
  const supabase = getSupabaseServerClient();
  if (!cfg || !supabase) {
    return NextResponse.json({ ok: false, error: "서버 환경변수가 없습니다." }, { status: 500 });
  }
  const loaded = await loadSheetSync(supabase, id);
  if (!loaded.ok) return NextResponse.json({ ok: false, error: loaded.error }, { status: 500 });
  if (!loaded.sync) {
    return NextResponse.json({ ok: false, error: "되돌릴 기록이 없습니다. 이미 되돌렸을 수 있습니다." }, { status: 404 });
  }
  const undone = await undoLedger(googleSheetsApi(cfg), loaded.sync);
  if (!undone.ok) {
    return NextResponse.json(undone, { status: undone.code === "changed" ? 409 : 502 });
  }
  const marked = await markSheetSyncUndone(supabase, id);
  const shifted = marked.ok ? await shiftLaterSheetSyncs(supabase, loaded.sync) : marked;
  const warning = !marked.ok
    ? "시트에서는 지웠지만 기록을 고치지 못했습니다. 같은 파일을 다시 저장하면 들어가지 않을 수 있습니다."
    : !shifted.ok
      ? "시트에서는 지웠지만 아래 묶음들의 줄 번호를 고치지 못했습니다. 그 묶음은 되돌리기가 거절될 수 있습니다."
      : undefined;
  return NextResponse.json({ ok: true, removed: undone.removed, ...(warning ? { warning } : {}) });
}
