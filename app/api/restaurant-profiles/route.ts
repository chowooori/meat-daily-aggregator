import { NextResponse } from "next/server";
import { loadRestaurantProfiles, saveRestaurantProfiles } from "@/lib/supabase/saveProduction";
import { getSupabaseServerClient, missingSupabaseEnv } from "@/lib/supabase/server";

function noClient() {
  return NextResponse.json(
    { ok: false, error: `서버 환경변수가 없습니다: ${missingSupabaseEnv().join(", ")}` },
    { status: 500 },
  );
}

/** 식당 송장용 거래처 목록. 저장한 적이 없으면 빈 목록입니다. */
export async function GET() {
  const supabase = getSupabaseServerClient();
  if (!supabase) return noClient();
  const loaded = await loadRestaurantProfiles(supabase);
  return NextResponse.json(loaded, { status: loaded.ok ? 200 : 500 });
}

export async function POST(request: Request) {
  let body: { restaurants?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ ok: false, error: "잘못된 요청입니다." }, { status: 400 });
  }
  if (!body || !Array.isArray(body.restaurants)) {
    return NextResponse.json({ ok: false, error: "잘못된 요청입니다." }, { status: 400 });
  }
  const supabase = getSupabaseServerClient();
  if (!supabase) return noClient();
  const saved = await saveRestaurantProfiles(supabase, body.restaurants);
  return NextResponse.json(saved, { status: saved.ok ? 200 : 500 });
}
