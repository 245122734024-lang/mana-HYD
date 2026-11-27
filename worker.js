// Cloudflare Worker: serves the website files and forwards /api/... to the Azure Function App.
const ORIGIN = "https://manahyd-api-cpgegcg7drhxd2h4.uaenorth-01.azurewebsites.net";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/")) {
      const upstream = new Request(ORIGIN + url.pathname + url.search, request);
      upstream.headers.delete("x-client-ip");
      upstream.headers.delete("x-proxy-secret");

      // Tell the backend the real visitor IP (for rate limits), proved with a shared secret
      const ip = request.headers.get("cf-connecting-ip");
      if (ip && env.PROXY_SECRET) {
        upstream.headers.set("x-client-ip", ip);
        upstream.headers.set("x-proxy-secret", env.PROXY_SECRET);
      }
      return fetch(upstream, { redirect: "manual" });
    }

    // Everything else: the website files
    return env.ASSETS.fetch(request);
  },
};
