import type { SiteSettings } from "@/core/services/settings";

/**
 * 分享卡片、订阅源和站点地图都需要完整的网址。页面只有请求头，路由还能从请求网址取值。
 * 站长在"站点设置"里填了网站地址就用它；没填时用这次访问的地址。
 * 站点前面有反向代理时，真实的域名和协议在 x-forwarded-* 请求头里。
 */
export function baseUrl({ headers, url }: { headers: Headers; url?: string }, site: SiteSettings): string {
  if (site.url) return site.url;
  const requestUrl = url ? new URL(url) : undefined;
  const proto = headers.get("x-forwarded-proto")?.split(",")[0].trim().toLowerCase();
  const protocol = proto === "https" || proto === "http" ? `${proto}:` : requestUrl?.protocol ?? "http:";
  const forwardedHost = headers.get("x-forwarded-host")?.split(",")[0].trim();
  for (const host of [forwardedHost, headers.get("host"), requestUrl?.host]) {
    if (!host || /[\s,/@?#\\]/.test(host)) continue;
    const origin = URL.parse(`${protocol}//${host}`);
    if (origin) return origin.origin;
  }
  return "";
}

/** 把文字放进 XML 之前转义。 */
export const xml = (text: string) =>
  text.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]!);
