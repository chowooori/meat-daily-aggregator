import { NextResponse } from "next/server";
import { googleSheetsApi, missingSheetsEnv, sheetsConfig } from "@/lib/sheets/googleSheets";
import { appendLedger, cleanLedgerRows, findMonthTab, newMonthTabName } from "@/lib/sheets/salesLedger";
import { listSheetSyncs, loadSheetSentIds, recordSheetSent } from "@/lib/supabase/saveProduction";
import { getSupabaseServerClient, missingSupabaseEnv } from "@/lib/supabase/server";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * ?date=YYYY-MM-DD&history=1: 그 날짜에 시트에 넣은 묶음(되돌리기용).
 * ?date=YYYY-MM-DD: 연결 확인(읽기만). 그달 탭이 있는지, A열 마지막 줄이 몇 번인지.
 */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const date = params.get("date") ?? "";
  if (!DATE.test(date)) {
    return NextResponse.json({ ok: false, code: "error", error: "날짜가 없습니다." }, { status: 400 });
  }
  if (params.get("history")) {
    const supabase = getSupabaseServerClient();
    if (!supabase) return NextResponse.json({ ok: false, error: "서버 환경변수가 없습니다." }, { status: 500 });
    const listed = await listSheetSyncs(supabase, date);
    return NextResponse.json(listed, { status: listed.ok ? 200 : 500 });
  }
  const cfg = sheetsConfig();
  if (!cfg) {
    return NextResponse.json({ ok: false, code: "not_configured", missing: missingSheetsEnv() });
  }
  try {
    const api = googleSheetsApi(cfg);
    const tabs = await api.tabs();
    const tab = findMonthTab(date, tabs.map((t) => t.title));
    if (!tab) {
      // 읽기 전용이라 여기서는 만들지 않습니다. 저장할 때 새로 만듭니다.
      return NextResponse.json({ ok: true, tab: null, willCreate: newMonthTabName(date) });
    }
    return NextResponse.json({ ok: true, tab, lastRow: await api.lastRow(tab) });
  } catch (err) {
    return NextResponse.json(
      { ok: false, code: "error", error: err instanceof Error ? err.message : String(err) },
      { status: 502 },
    );
  }
}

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
    return NextResponse.json(appended, { status: 502 });
  }
  let warning: string | undefined;
  if (appended.added && appended.tab && appended.startRow) {
    const recorded = await recordSheetSent(supabase, date, {
      tab: appended.tab,
      startRow: appended.startRow,
      ids: appended.ids,
      fingerprint: appended.fingerprint ?? "",
    });
    if (!recorded.ok) warning = "시트에는 넣었지만 보낸 기록을 남기지 못했습니다. 같은 파일을 다시 저장하면 두 번 들어갈 수 있습니다.";
  }
  return NextResponse.json({
    ok: true,
    tab: appended.tab,
    added: appended.added,
    skipped: appended.skipped,
    ...(appended.created ? { created: true } : {}),
    ...(warning ? { warning } : {}),
  });
}
