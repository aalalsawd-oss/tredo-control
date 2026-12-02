// Lightweight tests for Worker approval guards. Run: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/index.js";

// Minimal fake D1: returns the configured post for SELECT ... FROM posts, records writes.
function fakeDb(postStatus, opts = {}) {
  const writes = [];
  return {
    writes,
    prepare(sql) {
      return {
        bind() { return this; },
        async first() {
          if (/COUNT\(\*\)/i.test(sql)) return { n: opts.accountPosts || 0 };
          if (/FROM accounts/i.test(sql)) return opts.noAccount ? null : { id: "a1" };
          return /FROM posts/i.test(sql) ? (postStatus ? { id: "p1", status: postStatus } : null) : null;
        },
        async all() { return { results: [] }; },
        async run() { writes.push(sql); return { meta: { changes: 1 } }; }
      };
    }
  };
}
const env = (db) => ({ ALLOWED_EMAIL: "owner@example.com", TREDO_DB: db });
const ctx = { access: { getIdentity: async () => ({ email: "owner@example.com" }) } };
const call = (path, db, method = "POST") =>
  worker.fetch(new Request("https://gw.example" + path, { method, body: method === "POST" ? "{}" : undefined }), env(db), ctx);

test("pending post cannot be marked published (needs approval first)", async () => {
  const db = fakeDb("pending_approval");
  const res = await call("/v1/studio/posts/p1/published", db);
  assert.equal(res.status, 409);
  assert.equal(db.writes.filter((q) => /UPDATE posts/i.test(q)).length, 0);
});
test("rejected post cannot be marked published", async () => {
  const res = await call("/v1/studio/posts/p1/published", fakeDb("rejected"));
  assert.equal(res.status, 409);
});
test("approved (scheduled) post can be marked published", async () => {
  const db = fakeDb("scheduled");
  const res = await call("/v1/studio/posts/p1/published", db);
  assert.equal(res.status, 200);
  assert.equal(db.writes.filter((q) => /UPDATE posts/i.test(q)).length, 1);
});
test("only pending posts can be approved", async () => {
  assert.equal((await call("/v1/studio/posts/p1/approve", fakeDb("published"))).status, 409);
  assert.equal((await call("/v1/studio/posts/p1/approve", fakeDb("pending_approval"))).status, 200);
});
test("unauthorized email is rejected", async () => {
  const res = await worker.fetch(new Request("https://gw.example/v1/studio/posts", { method: "GET" }), env(fakeDb("scheduled")),
    { access: { getIdentity: async () => ({ email: "intruder@example.com" }) } });
  assert.equal(res.status, 403);
});

test("CORS preflight allows PATCH and DELETE for the studio", async () => {
  const res = await worker.fetch(new Request("https://gw.example/v1/studio/posts/p1", {
    method: "OPTIONS",
    headers: { Origin: "https://feature-content-studio.tredo-control-preview.pages.dev", "Access-Control-Request-Method": "PATCH" }
  }), env(fakeDb("scheduled")), ctx);
  const methods = res.headers.get("Access-Control-Allow-Methods") || "";
  assert.match(methods, /PATCH/);
  assert.match(methods, /DELETE/);
});

test("POST /edit and /delete aliases work without a CORS preflight", async () => {
  const del = fakeDb("pending_approval");
  const r1 = await call("/v1/studio/posts/p1/delete", del);
  assert.equal(r1.status, 200);
  assert.equal(del.writes.filter((q) => /DELETE FROM posts/i.test(q)).length, 1);
  const edit = fakeDb("pending_approval");
  const r2 = await call("/v1/studio/posts/p1/edit", edit);
  assert.equal(r2.status, 200);
  assert.equal(edit.writes.filter((q) => /UPDATE posts SET account_id/i.test(q)).length, 1);
});
test("alias keeps the pending-only rule for edits", async () => {
  assert.equal((await call("/v1/studio/posts/p1/edit", fakeDb("published"))).status, 409);
});
test("plain DELETE and PATCH still work", async () => {
  assert.equal((await call("/v1/studio/posts/p1", fakeDb("pending_approval"), "DELETE")).status, 200);
  assert.equal((await worker.fetch(new Request("https://gw.example/v1/studio/posts/p1", { method: "PATCH", body: "{}" }), env(fakeDb("pending_approval")), ctx)).status, 200);
});

test("account delete: ok, 404 when missing, 409 while posts still use it", async () => {
  const ok = fakeDb("pending_approval");
  assert.equal((await call("/v1/studio/accounts/a1/delete", ok)).status, 200);
  assert.equal(ok.writes.filter((q) => /DELETE FROM accounts/i.test(q)).length, 1);
  assert.equal((await call("/v1/studio/accounts/a1/delete", fakeDb("pending_approval", { noAccount: true }))).status, 404);
  const busy = fakeDb("pending_approval", { accountPosts: 2 });
  assert.equal((await call("/v1/studio/accounts/a1/delete", busy)).status, 409);
  assert.equal(busy.writes.filter((q) => /DELETE FROM accounts/i.test(q)).length, 0);
});
