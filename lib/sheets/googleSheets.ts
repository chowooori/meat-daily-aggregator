/** 서버 전용: 서비스 계정(로봇 계정)으로 구글 시트에 씁니다. */
import { createSign } from "node:crypto";
import type { SheetsApi, SheetTab } from "./salesLedger";

export interface SheetsConfig {
  email: string;
  privateKey: string;
  spreadsheetId: string;
}

const ENV = ["GOOGLE_SERVICE_ACCOUNT_EMAIL", "GOOGLE_SERVICE_ACCOUNT_KEY", "SALES_SHEET_ID"] as const;

export function missingSheetsEnv(): string[] {
  return ENV.filter((name) => !process.env[name]?.trim());
}

export function sheetsConfig(): SheetsConfig | null {
  if (missingSheetsEnv().length) return null;
  return {
    email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL!.trim(),
    // Vercel에 한 줄로 넣으면 줄바꿈이 \n 글자로 들어옵니다.
    privateKey: process.env.GOOGLE_SERVICE_ACCOUNT_KEY!.replace(/\\n/g, "\n").trim(),
    spreadsheetId: process.env.SALES_SHEET_ID!.trim(),
  };
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function accessToken(cfg: SheetsConfig, fetchImpl: typeof fetch): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: cfg.email,
      scope: "https://www.googleapis.com/auth/spreadsheets",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    }),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  const assertion = `${header}.${claims}.${base64url(signer.sign(cfg.privateKey))}`;
  const response = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  const body = (await response.json()) as { access_token?: string; error_description?: string };
  if (!response.ok || !body.access_token) {
    throw new Error(`구글 로그인 실패: ${body.error_description ?? response.status}`);
  }
  return body.access_token;
}

function a1(title: string, range: string): string {
  return `'${title.replace(/'/g, "''")}'!${range}`;
}

export function googleSheetsApi(
  cfg: SheetsConfig,
  fetchImpl: typeof fetch = fetch,
): SheetsApi & { formulas(title: string, range: string): Promise<unknown[][]> } {
  const base = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(cfg.spreadsheetId)}`;
  let token: Promise<string> | null = null;

  async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
    token ??= accessToken(cfg, fetchImpl);
    const response = await fetchImpl(`${base}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${await token}`, "Content-Type": "application/json" },
    });
    const body = (await response.json().catch(() => ({}))) as T & { error?: { message?: string; status?: string } };
    if (!response.ok) {
      if (response.status === 403) throw new Error("시트 편집 권한이 없습니다. 로봇 계정에 편집자 공유를 해주세요.");
      if (response.status === 404) throw new Error("시트를 찾지 못했습니다. SALES_SHEET_ID를 확인하세요.");
      throw new Error(`구글 시트 오류 ${response.status}: ${body.error?.message ?? ""}`.trim());
    }
    return body;
  }

  return {
    async tabs(): Promise<SheetTab[]> {
      const body = await call<{
        sheets?: { properties?: { title?: string; sheetId?: number; gridProperties?: { rowCount?: number } } }[];
      }>("?fields=sheets.properties(title,sheetId,gridProperties.rowCount)");
      return (body.sheets ?? []).map((s) => ({
        title: String(s.properties?.title ?? ""),
        sheetId: Number(s.properties?.sheetId ?? 0),
        rowCount: Number(s.properties?.gridProperties?.rowCount ?? 0),
      }));
    },
    /** 진단용: 범위의 수식(값 아님). */
    async formulas(title: string, range: string): Promise<unknown[][]> {
      const body = await call<{ values?: unknown[][] }>(
        `/values/${encodeURIComponent(a1(title, range))}?valueRenderOption=FORMULA`,
      );
      return body.values ?? [];
    },
    async lastRow(title) {
      const body = await call<{ values?: unknown[][] }>(
        `/values/${encodeURIComponent(a1(title, "A:A"))}?majorDimension=ROWS`,
      );
      const values = body.values ?? [];
      for (let i = values.length - 1; i >= 0; i--) {
        if (String(values[i]?.[0] ?? "").trim()) return i + 1;
      }
      return 0;
    },
    async addRows(sheetId, count) {
      await call(":batchUpdate", {
        method: "POST",
        body: JSON.stringify({
          requests: [{ appendDimension: { sheetId, dimension: "ROWS", length: count } }],
        }),
      });
    },
    async write(title, startRow, values) {
      const endRow = startRow + values.length - 1;
      // 붙여넣기와 같게 USER_ENTERED: 숫자는 숫자로, 날짜는 날짜로 들어갑니다.
      await call(`/values/${encodeURIComponent(a1(title, `A${startRow}:K${endRow}`))}?valueInputOption=USER_ENTERED`, {
        method: "PUT",
        body: JSON.stringify({ majorDimension: "ROWS", values }),
      });
    },
  };
}
