const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const test = require("node:test");
const axios = require("axios");
const request = require("supertest");
const { createApp } = require("../server");
const { fetchPage } = require("../lib/safe-fetch");

const requestedUrl = "https://example.test/product";
const finalUrl = "https://www.example.test/store/product/";
const html = `<link rel="canonical" href="./">
  <meta property="og:url" content="./">
  <meta property="og:image" content="preview.jpg">
  <meta name="twitter:image" content="../card.png">`;

function fixture(destination) {
  const client = {
    async get(_url, options) {
      const { protocol, hostname, pathname } = new URL(destination);
      options.beforeRedirect({ protocol, hostname, path: pathname });
      return {
        headers: { "content-type": "text/html" },
        data: html,
      };
    },
  };
  return createApp({
    pageFetcher: (url) => fetchPage(url, { client }),
    sitemapFetcher: async () => `<urlset><url><loc>${requestedUrl}</loc></url></urlset>`,
    imageInspector: async (url) => ({ url, reachable: false }),
  });
}

test("the Node transport retains the last URL through multiple redirects", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/start") return res.writeHead(302, { Location: "/middle" }).end();
    if (req.url === "/middle") {
      return res.writeHead(301, { Location: "http://www.example.test/store/?id=2" }).end();
    }
    res.writeHead(200, { "Content-Type": "text/html" }).end(html);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  // Route only this test client's sockets to the fixture without external DNS or traffic.
  const httpAgent = new http.Agent();
  httpAgent.createConnection = () => net.connect(server.address().port, "127.0.0.1");
  const client = axios.create({ httpAgent });
  const direct = "http://example.test/article?q=1#chapter";
  assert.equal((await fetchPage(direct, { client })).finalUrl, direct);
  const page = await fetchPage("http://example.test/start", { client });
  assert.deepEqual(page, { html, finalUrl: "http://www.example.test/store/?id=2" });
});

test("redirected reports audit the destination and replay the original URL", async () => {
  const app = fixture(finalUrl);
  const query = { url: requestedUrl };
  const { body } = await request(app).get("/api/analyze").query(query).expect(200);
  assert.deepEqual(body.source, { mode: "url", requestedUrl, finalUrl });
  assert.equal(body.url, finalUrl);
  assert.equal(body.metadata.canonical.raw, "./");
  assert.equal(body.metadata.canonical.url, finalUrl);
  assert.equal(body.metadata.openGraph.url.url, finalUrl);
  assert.equal(body.images.openGraph.url, finalUrl + "preview.jpg");
  assert.equal(body.images.twitter.url, "https://www.example.test/store/card.png");
  const page = await request(app).get("/").query(query).expect(200);
  assert.ok(page.text.includes("/api/analyze?url=" + encodeURIComponent(requestedUrl)));
  const report = await request(app).get("/report.md").query(query).expect(200);
  assert.ok(report.text.includes(finalUrl));
});

test("sampled pages resolve metadata at their destination and keep the sitemap entry", async () => {
  const { body } = await request(fixture(finalUrl)).get("/api/site")
    .query({ url: "https://example.test/sitemap.xml" }).expect(200);
  const [page] = body.pages;
  assert.equal(page.url, requestedUrl);
  assert.equal(page.metadata.canonical, finalUrl);
  assert.equal(page.metadata.openGraphImage, finalUrl + "preview.jpg");
});

test("a private redirect is rejected without disclosing the URL", async () => {
  const { body } = await request(fixture("http://127.0.0.1/secret"))
    .get("/api/analyze").query({ url: requestedUrl }).expect(400);
  assert.doesNotMatch(body.error, /secret|127\.0\.0\.1/);
});
