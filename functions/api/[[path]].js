// Cloudflare Pages Function: forwards every /api/... request to the Azure Function App.
// The visitor's browser only ever talks to your Cloudflare address.
const ORIGIN = "https://manahyd-api-cpgegcg7drhxd2h4.uaenorth-01.azurewebsites.net";

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);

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
