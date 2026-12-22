import { NextResponse } from "next/server";
import {
  listShippingDates,
  loadShippingOrders,
  saveShippingOrders,
} from "@/lib/supabase/saveProduction";
import { getSupabaseServerClient, missingSupabaseEnv } from "@/lib/supabase/server";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function noClient() {
  return NextResponse.json(
    { ok: false, error: `서버 환경변수가 없습니다: ${missingSupabaseEnv().join(", ")}` },
    { status: 500 },
  );
}

/** ?date=YYYY-MM-DD 그 날짜 오더, ?dates=1 오더가 있는 날짜 목록. */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const supabase = getSupabaseServerClient();
  if (!supabase) return noClient();
  if (params.get("dates")) {
    const listed = await listShippingDates(supabase);
    return NextResponse.json(listed, { status: listed.ok ? 200 : 500 });
  }
  const date = params.get("date") ?? "";
  if (!DATE.test(date)) {
    return NextResponse.json({ ok: false, error: "날짜가 없습니다." }, { status: 400 });
  }
  const loaded = await loadShippingOrders(supabase, date);
  return NextResponse.json(loaded, { status: loaded.ok ? 200 : 500 });
}

export async function POST(request: Request) {
  let body: { date?: unknown; orders?: unknown; baseJobId?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: "잘못된 요청입니다." }, { status: 400 });
  }
  const date = String(body?.date ?? "");
  if (!DATE.test(date) || !Array.isArray(body.orders)) {
    return NextResponse.json({ ok: false, error: "잘못된 요청입니다." }, { status: 400 });
  }
  const baseJobId = body.baseJobId === null || body.baseJobId === undefined ? null : Number(body.baseJobId);
  const supabase = getSupabaseServerClient();
  if (!supabase) return noClient();
  const saved = await saveShippingOrders(supabase, date, body.orders, baseJobId);
  const status = saved.ok ? 200 : saved.conflict ? 409 : 500;
  return NextResponse.json(saved, { status });
}
