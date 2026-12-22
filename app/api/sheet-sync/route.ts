import { NextResponse } from "next/server";
import { googleSheetsApi, sheetsConfig } from "@/lib/sheets/googleSheets";
import { appendLedger, cleanLedgerRows } from "@/lib/sheets/salesLedger";
import { loadSheetSentIds, recordSheetSent } from "@/lib/supabase/saveProduction";
import { getSupabaseServerClient, missingSupabaseEnv } from "@/lib/supabase/server";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** 매출장부 행을 "온라인 매출" 그달 탭 맨 아래에 붙입니다. 이미 보낸 주문고유번호는 건너뜁니다. */
export async function POST(request: Request) {
  let body: { date?: unknown; rows?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, code: "error", error: "잘못된 요청입니다." }, { status: 400 });
  }
  const date = String(body?.date ?? "");
  const rows = cleanLedgerRows(body?.rows);
  if (!DATE.test(date) || !rows) {
    return NextResponse.json({ ok: false, code: "error", error: "잘못된 요청입니다." }, { status: 400 });
  }

  const cfg = sheetsConfig();
  if (!cfg) {
    return NextResponse.json({ ok: false, code: "not_configured", error: "구글 시트 연결 전입니다." });
  }
  const supabase = getSupabaseServerClient();
  if (!supabase) {
    return NextResponse.json(
      { ok: false, code: "error", error: `서버 환경변수가 없습니다: ${missingSupabaseEnv().join(", ")}` },
      { status: 500 },
    );
  }

  const sent = await loadSheetSentIds(supabase);
  if (!sent.ok) {
    return NextResponse.json({ ok: false, code: "error", error: sent.error }, { status: 500 });
  }
  const appended = await appendLedger(googleSheetsApi(cfg), date, rows, sent.ids);
  if (!appended.ok) {
    return NextResponse.json(appended, { status: appended.code === "no_tab" ? 200 : 502 });
  }
  let warning: string | undefined;
  if (appended.added && appended.tab && appended.startRow) {
    const recorded = await recordSheetSent(supabase, date, {
      tab: appended.tab,
      startRow: appended.startRow,
      ids: appended.ids,
    });
    if (!recorded.ok) warning = "시트에는 넣었지만 보낸 기록을 남기지 못했습니다. 같은 파일을 다시 저장하면 두 번 들어갈 수 있습니다.";
  }
  return NextResponse.json({
    ok: true,
    tab: appended.tab,
    added: appended.added,
    skipped: appended.skipped,
    ...(warning ? { warning } : {}),
  });
}
