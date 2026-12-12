import { headers } from "next/headers";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "@/core/services/settings";
import { baseUrl } from "../base-url";
import { generateMetadata } from "../layout";
import { loadSite } from "../site";

vi.mock("next/font/google", () => ({ Geist_Mono: () => ({ variable: "" }) }));
vi.mock("next/headers", () => ({ headers: vi.fn() }));
vi.mock("../site", () => ({ loadSite: vi.fn() }));

describe("分享卡片的网址", () => {
  it("没有配置网站地址时，每次请求都使用对外的域名和协议", async () => {
    vi.mocked(loadSite).mockResolvedValue(DEFAULT_SETTINGS);
    vi.mocked(headers).mockResolvedValueOnce(new Headers({
      host: "127.0.0.1:3000",
      "x-forwarded-host": "blog.example.com, proxy.internal",
      "x-forwarded-proto": "https, http",
    }));
    const proxied = await generateMetadata();
    expect(new URL("/opengraph-image", proxied.metadataBase ?? undefined).href).toBe("https://blog.example.com/opengraph-image");

    vi.mocked(headers).mockResolvedValueOnce(new Headers({ host: "example.org:7861" }));
    const direct = await generateMetadata();
    expect(new URL("/posts/demo/opengraph-image", direct.metadataBase ?? undefined).href).toBe("http://example.org:7861/posts/demo/opengraph-image");
  });

  it("站长设置的网站地址优先于请求头", async () => {
    vi.mocked(loadSite).mockResolvedValue({ ...DEFAULT_SETTINGS, url: "https://blog.example.com" });
    vi.mocked(headers).mockResolvedValue(new Headers({ host: "preview.example.org" }));
    const metadata = await generateMetadata();
    expect(new URL("/opengraph-image", metadata.metadataBase ?? undefined).origin).toBe("https://blog.example.com");
  });

  it("无效的代理头不会使页面报错，订阅源也能回退到请求网址", async () => {
    vi.mocked(loadSite).mockResolvedValue(DEFAULT_SETTINGS);
    const invalid = new Headers({ host: "example.org", "x-forwarded-host": "bad:port", "x-forwarded-proto": "invalid" });
    vi.mocked(headers).mockResolvedValue(invalid);
    const metadata = await generateMetadata();
    expect(new URL("/opengraph-image", metadata.metadataBase ?? undefined).origin).toBe("http://example.org");
    expect(baseUrl(new Request("https://example.org/feed.xml"), DEFAULT_SETTINGS)).toBe("https://example.org");
  });
});
