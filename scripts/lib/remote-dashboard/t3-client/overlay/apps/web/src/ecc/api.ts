type Json = Record<string, unknown>;
let csrf = "";
let refresh: Promise<Json> | undefined;

async function request<T>(path: string, body?: Json, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined
      ? { Accept: "application/json" }
      : { Accept: "application/json", "Content-Type": "application/json", "X-ECC-CSRF": csrf },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal ? { signal } : {}),
  });
  if (response.status === 401) {
    const next = location.pathname.startsWith("/sessions") ? location.pathname : "/sessions";
    location.assign("/login?next=" + encodeURIComponent(next));
    throw new Error("登录已过期，请重新登录 ECC。");
  }
  const payload = await response.json();
  if (!response.ok) throw new Error(typeof payload.error === "string" ? payload.error : `ECC 请求失败（${response.status}）。`);
  return payload as T;
}

export function eccGet<T = Json>(path: string, signal?: AbortSignal): Promise<T> {
  return request<T>(path, undefined, signal);
}

export async function eccPost<T = Json>(path: string, body: Json): Promise<T> {
  if (!csrf) await bootstrap();
  return request<T>(path, body);
}

export function bootstrap<T = Json>(): Promise<T> {
  refresh ??= eccGet("/api/remote/bootstrap").then(data => {
    csrf = typeof data.csrf === "string" ? data.csrf : "";
    return data;
  }).finally(() => { refresh = undefined; });
  return refresh as Promise<T>;
}

export async function logout() {
  await eccPost("/logout", {});
  location.assign("/login");
}
