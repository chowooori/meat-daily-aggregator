import { NextResponse } from "next/server";
import { googleSheetsApi, missingSheetsEnv, sheetsConfig } from "@/lib/sheets/googleSheets";
import { appendLedger, cleanLedgerRows, findMonthTab, monthTabNames } from "@/lib/sheets/salesLedger";
import { loadSheetSentIds, recordSheetSent } from "@/lib/supabase/saveProduction";
import { getSupabaseServerClient, missingSupabaseEnv } from "@/lib/supabase/server";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** 연결 확인(읽기만): ?date=YYYY-MM-DD 그달 탭이 있는지, A열 마지막 줄이 몇 번인지. */
export async function GET(request: Request) {
  const date = new URL(request.url).searchParams.get("date") ?? "";
  if (!DATE.test(date)) {
    return NextResponse.json({ ok: false, code: "error", error: "날짜가 없습니다." }, { status: 400 });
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
      return NextResponse.json({ ok: false, code: "no_tab", error: `"${monthTabNames(date)[0]}" 탭이 없습니다.` });
    }
    const lastRow = await api.lastRow(tab);
    // 진단: 총 매출(L)·입금일(M) 열이 수식인지(머리줄, 2행, 마지막 줄, 그 아래 줄).
    const probe = {
      L1M1: await api.formulas(tab, "L1:M2"),
      last: await api.formulas(tab, `L${lastRow}:M${lastRow + 1}`),
    };
    return NextResponse.json({ ok: true, tab, lastRow, probe });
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
