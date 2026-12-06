// Packages as a worker-side media cache: fetchPackage() fetches once, content goes only to subscribers.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, launch, openPage, freshChannel, eventually, sleep } from "./helpers.mjs";

let server, browser, context;
before(async () => {
  server = await startServer();
  browser = await launch();
  context = await browser.newContext();
});
after(async () => {
  await context?.close();
  await browser?.close();
  await server?.close();
});

let tagCounter = 0;
/** A unique /gen/ url, so request counts are per test. */
function gen(path, params = {}) {
  return `${path}?${new URLSearchParams({ ...params, tag: String(++tagCounter) })}`;
}

async function tabs(n, query = "") {
  const channel = freshChannel();
  const url = `${server.A}/fixtures/page.html?channel=${channel}${query}`;
  const out = [];
  for (let i = 0; i < n; i++) out.push(await openPage(context, url));
  return { pages: out, channel, url };
}

/** Subscribe a tab to `address`; every delivery lands in window.log as { name: address, message: item }. */
const subscribe = (page, address) =>
  page.evaluate((a) => {
    window.unsub ??= {};
    window.unsub[a] = postal.package(a, (item) => window.log.push({ name: a, message: item }));
  }, address);

/** Last non-null content a tab received at `address`, described (Blobs can't leave the page). */
const lastContent = (page, address) =>
  page.evaluate(async (a) => {
    const e = window.log.filter((x) => x.name === a && x.message.content !== null).at(-1);
    if (!e) return undefined;
    const c = e.message.content;
    if (c instanceof Blob) {
      const bytes = new Uint8Array(await c.arrayBuffer());
      return { kind: "Blob", size: c.size, type: c.type, head: [...bytes.slice(0, 4)], tail: bytes.at(-1) };
    }
    if (c instanceof ArrayBuffer) return { kind: "ArrayBuffer", size: c.byteLength };
    if (Array.isArray(c)) return { kind: "Array", length: c.length, last: c.at(-1) };
    return { kind: typeof c, value: c };
  }, address);

/** Count package-update messages a tab sees on the shared channel and on its own inbox. */
const spyOnPackageTraffic = (page, channel) =>
  page.evaluate((ch) => {
    window.spied = { shared: 0, inbox: 0 };
    const watch = (name, key) => {
      const bc = new BroadcastChannel(name);
      bc.onmessage = (e) => {
        if (e.data && e.data.kind === "package-update") window.spied[key]++;
      };
    };
    watch(ch, "shared");
    watch(`${ch}#inbox#${postal.id}`, "inbox");
  }, channel);

test("fetchPackage: 3 tabs asking at once cause one fetch; each gets the same Blob", async () => {
  const { pages } = await tabs(3);
  const path = gen("/gen/bytes", { n: 2_000_000, delay: 300 });
  for (const p of pages) await subscribe(p, "media");
  await Promise.all(pages.map((p) => p.evaluate((u) => postal.fetchPackage("media", u), path)));
  for (const p of pages) {
    await eventually(p, () => window.log.some((e) => e.name === "media" && e.message.content instanceof Blob), null, {
      label: "blob delivered",
      timeout: 5000,
    });
    assert.deepEqual(await lastContent(p, "media"), {
      kind: "Blob", size: 2_000_000, type: "application/octet-stream", head: [0, 1, 2, 3], tail: 1_999_999 % 251,
    });
  }
  assert.equal(server.hits(path), 1, "fetched once");
});

test("fetchPackage: a tab that subscribes later gets the cached copy without a new fetch", async () => {
  const { pages: [a], url } = await tabs(1);
  const path = gen("/gen/bytes", { n: 50_000 });
  await subscribe(a, "media");
  await a.evaluate((u) => postal.fetchPackage("media", u), path);
  await eventually(a, () => window.log.some((e) => e.message.content instanceof Blob), null);

  const late = await openPage(context, url);
  await subscribe(late, "media");
  await late.evaluate((u) => postal.fetchPackage("media", u), path); // asking again is harmless
  await eventually(late, () => window.log.some((e) => e.message.content instanceof Blob), null, { label: "late tab" });
  assert.equal((await lastContent(late, "media")).size, 50_000);
  await sleep(200);
  assert.equal(server.hits(path), 1, "served from the worker's cache");
});

test("fetchPackage: content reaches only subscribed tabs, never the shared channel", async () => {
  const { pages: [a, bystander], channel } = await tabs(2);
  await spyOnPackageTraffic(a, channel);
  await spyOnPackageTraffic(bystander, channel);
  await subscribe(a, "media");
  await a.evaluate((u) => postal.fetchPackage("media", u), gen("/gen/bytes", { n: 100_000 }));
  await eventually(a, () => window.log.some((e) => e.message.content instanceof Blob), null);
  await sleep(200);
  const spiedA = await a.evaluate(() => window.spied);
  assert.ok(spiedA.inbox >= 2, `subscriber's inbox got the open reply and the content (${JSON.stringify(spiedA)})`);
  assert.equal(spiedA.shared, 0);
  assert.deepEqual(await bystander.evaluate(() => window.spied), { shared: 0, inbox: 0 });
});

test("fetchPackage: after unsubscribing, a tab stops receiving content", async () => {
  const { pages: [a, b], channel } = await tabs(2);
  await subscribe(a, "media");
  await subscribe(b, "media");
  await sleep(100);
  await b.evaluate(() => window.unsub.media());
  await sleep(100);
  await spyOnPackageTraffic(b, channel);
  await a.evaluate((u) => postal.fetchPackage("media", u), gen("/gen/bytes", { n: 10_000 }));
  await eventually(a, () => window.log.some((e) => e.message.content instanceof Blob), null);
  await sleep(200);
  assert.deepEqual(await b.evaluate(() => window.spied), { shared: 0, inbox: 0 });
});

test("fetchPackage: as json / arrayBuffer / text", async () => {
  const { pages: [a] } = await tabs(1);
  for (const address of ["j", "ab", "t"]) await subscribe(a, address);
  await a.evaluate(
    ([j, ab, t]) => {
      postal.fetchPackage("j", j, { as: "json" });
      postal.fetchPackage("ab", ab, { as: "arrayBuffer" });
      postal.fetchPackage("t", t, { as: "text" });
    },
    [gen("/gen/json", { n: 100_000 }), gen("/gen/bytes", { n: 4096 }), "/fixtures/file.txt"],
  );
  await eventually(a, () => ["j", "ab", "t"].every((n) => window.log.some((e) => e.name === n && e.message.content !== null)), null);
  assert.deepEqual(await lastContent(a, "j"), { kind: "Array", length: 100_000, last: 99_999 });
  assert.deepEqual(await lastContent(a, "ab"), { kind: "ArrayBuffer", size: 4096 });
  assert.equal((await lastContent(a, "t")).value.trim(), "hello-package");
});

test("fetchPackage: a failed fetch is reported to the tab that asked, and can be retried", async () => {
  const { pages: [a, b] } = await tabs(2);
  await subscribe(a, "media");
  await subscribe(b, "media");
  await a.evaluate(() => postal.fetchPackage("media", "/gen/missing"));
  const err = await eventually(a, () => window.errors.find((e) => e.includes("fetchPackage")), null, { label: "error" });
  assert.match(err, /\/gen\/missing.*HTTP 404/);
  assert.deepEqual(await b.evaluate(() => window.errors), [], "only the requester hears about it");
  await a.evaluate(() => postal.fetchPackage("media", "/gen/missing"));
  await eventually(a, () => window.errors.filter((e) => e.includes("fetchPackage")).length === 2, null, { label: "retried" });
});

test("unpack() releases the cache: subscribers get null, the next fetchPackage fetches again", async () => {
  const { pages: [a, b] } = await tabs(2);
  const path = gen("/gen/bytes", { n: 1000 });
  await subscribe(a, "media");
  await subscribe(b, "media");
  await a.evaluate((u) => postal.fetchPackage("media", u), path);
  await eventually(b, () => window.log.some((e) => e.message.content instanceof Blob), null);
  await a.evaluate(() => postal.unpack("media"));
  await eventually(b, () => window.log.at(-1).message.content === null, null, { label: "null after unpack" });
  await a.evaluate((u) => postal.fetchPackage("media", u), path);
  await eventually(b, () => window.log.at(-1).message.content instanceof Blob, null, { label: "refetched" });
  assert.equal(server.hits(path), 2);
});

test("fetchPackage { refresh: true } fetches again and redelivers", async () => {
  const { pages: [a] } = await tabs(1);
  const path = gen("/gen/bytes", { n: 1000 });
  await subscribe(a, "media");
  await a.evaluate((u) => postal.fetchPackage("media", u), path);
  await eventually(a, () => window.log.filter((e) => e.message.content instanceof Blob).length === 1, null);
  await a.evaluate((u) => postal.fetchPackage("media", u, { refresh: true }), path);
  await eventually(a, () => window.log.filter((e) => e.message.content instanceof Blob).length === 2, null);
  assert.equal(server.hits(path), 2);
});

test("pack() replaces fetched content and cancels a fetch in flight", async () => {
  const { pages: [a] } = await tabs(1);
  await subscribe(a, "media");
  await a.evaluate((u) => {
    postal.fetchPackage("media", u);
    postal.pack("media", "packed by hand");
  }, gen("/gen/bytes", { n: 1000, delay: 300 }));
  await sleep(600);
  const delivered = await a.evaluate(() => window.log.filter((e) => e.message.content !== null).map((e) => typeof e.message.content));
  assert.deepEqual(delivered, ["string"], "the slow fetch did not overwrite the packed value");
});

test("worker scripts can prefetch with pw.fetchPackage, and their own handlers see the content", async () => {
  const { pages: [a] } = await tabs(1);
  await a.evaluate(() => {
    postal.on("worker-got", rec("worker-got"));
    postal.load("/fixtures/worker-prefetch.js");
  });
  await subscribe(a, "prefetched");
  await sleep(150);
  await a.evaluate((u) => postal.fire("prefetch", new URL(u, location.href).href), gen("/gen/json", { n: 500 }));
  const got = await eventually(a, () => window.log.find((e) => e.name === "worker-got"), null, { label: "worker handler" });
  assert.equal(got.message, 500);
  await eventually(a, () => window.log.some((e) => e.name === "prefetched" && Array.isArray(e.message.content)), null);
});

test("a cached WAV plays in 3 tabs, each through its own object URL", async () => {
  const { pages } = await tabs(3);
  const path = gen("/gen/audio.wav", { s: 2 });
  for (const p of pages) {
    await p.evaluate(() => {
      postal.package("song", ({ content }) => {
        if (!(content instanceof Blob)) return;
        const audio = new Audio();
        audio.onloadedmetadata = () => (window.duration = audio.duration);
        audio.onerror = () => window.errors.push("audio error");
        audio.src = URL.createObjectURL(content);
      });
    });
  }
  await pages[0].evaluate((u) => postal.fetchPackage("song", u), path);
  for (const p of pages) {
    const duration = await eventually(p, () => window.duration, null, { label: "audio metadata", timeout: 5000 });
    assert.ok(Math.abs(duration - 2) < 0.01, `duration ${duration}`);
    assert.deepEqual(await p.evaluate(() => window.errors), []);
  }
  assert.equal(server.hits(path), 1);
});

test("fallback mode: after leader handover the new worker refetches, and late tabs still get the content", async () => {
  const { pages: [leader, b], url } = await tabs(2, "&nosw=1");
  const path = gen("/gen/bytes", { n: 20_000 });
  assert.equal(await b.evaluate(() => postal.mode), "dedicated");
  await subscribe(b, "media");
  await b.evaluate((u) => postal.fetchPackage("media", u), path);
  await eventually(b, () => window.log.some((e) => e.message.content instanceof Blob), null);
  assert.equal(server.hits(path), 1);

  await leader.close({ runBeforeUnload: true });
  await eventually({ evaluate: async () => server.hits(path) === 2 }, () => true, null, { label: "refetch after handover" });

  const c = await openPage(context, url);
  await subscribe(c, "media");
  await eventually(c, () => window.log.some((e) => e.message.content instanceof Blob), null, { label: "late tab after handover" });
  assert.equal((await lastContent(c, "media")).size, 20_000);
  assert.equal((await lastContent(b, "media")).size, 20_000, "b kept its content throughout");
  assert.equal(server.hits(path), 2);
});
