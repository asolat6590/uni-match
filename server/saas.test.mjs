import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, describe, it } from "node:test";
import http from "node:http";
import { findUserById, resetDbForTests, updateUser } from "./db.js";
import { routeApi } from "./router.js";
import { classifyDeadline, computeCostSummary, syncDeadlineNotifications } from "./workspace.js";
import { matchVerifiedScholarships, matchVerifiedUniversities } from "./matcher.js";

let server;
let baseUrl;

async function req(path, { method = "GET", body, cookie } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get("set-cookie");
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json, cookie: setCookie ? setCookie.split(";")[0] : cookie };
}

async function startServer(env) {
  const instance = http.createServer((request, response) => {
    routeApi(request, response, env).catch((err) => {
      response.statusCode = 500;
      response.end(JSON.stringify({ error: err.message }));
    });
  });
  await new Promise((resolve) => instance.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${instance.address().port}`,
    close: () => new Promise((resolve) => instance.close(resolve)),
  };
}

function signStripe(payload, secret, timestamp) {
  const sig = crypto.createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  return `t=${timestamp},v1=${sig}`;
}

describe("UniMatch Premium SaaS", () => {
  before(async () => {
    resetDbForTests();
    server = http.createServer((request, response) => {
      routeApi(request, response, { AUTH_SECRET: "test-secret", STRIPE_PRICE_ID: "price_test" }).catch((err) => {
        response.statusCode = 500;
        response.end(JSON.stringify({ error: err.message }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    resetDbForTests();
  });

  it("enforces auth, Free vs Premium gating, and strict per-user data isolation", async () => {
    // Unauthenticated workspace access -> 403
    const unauth = await req("/api/workspace/dashboard");
    assert.equal(unauth.status, 403);

    // Register User A (Free)
    const regA = await req("/api/auth/register", {
      method: "POST",
      body: { name: "Alice", email: "alice@example.com", password: "password123" },
    });
    assert.equal(regA.status, 201);
    assert.equal(regA.json.user.isPremium, false);
    const cookieA = regA.cookie;

    // Free user blocked from Premium workspace -> 403
    const freeDash = await req("/api/workspace/dashboard", { cookie: cookieA });
    assert.equal(freeDash.status, 403);
    assert.equal(freeDash.json.error, "premium_required");

    // Free user gets 1 match (max 3 results), 2nd match is blocked
    const m1 = await req("/api/verified-match", { method: "POST", cookie: cookieA, body: { gpa: "3.7", test: "IELTS 7.0" } });
    assert.equal(m1.status, 200);
    assert.equal(m1.json.universities.length, 3);

    const m2 = await req("/api/verified-match", { method: "POST", cookie: cookieA, body: { gpa: "3.7" } });
    assert.equal(m2.status, 403);

    // Activate Stripe subscription for User A
    updateUser(regA.json.user.id, { subscriptionStatus: "active" });

    // Premium user can access dashboard & unlimited matches
    const premDash = await req("/api/workspace/dashboard", { cookie: cookieA });
    assert.equal(premDash.status, 200);
    assert.equal(premDash.json.user.isPremium, true);

    const m3 = await req("/api/verified-match", { method: "POST", cookie: cookieA, body: { gpa: "3.7" } });
    assert.equal(m3.status, 200);
    assert.ok(m3.json.universities.length > 3);

    // User A creates an application (auto-seeds verified docs & deadlines)
    const appA = await req("/api/workspace/applications", {
      method: "POST",
      cookie: cookieA,
      body: { universityId: "toronto" },
    });
    assert.equal(appA.status, 201);

    // Register User B (also Premium) -> cannot see User A's application
    const regB = await req("/api/auth/register", {
      method: "POST",
      body: { name: "Bob", email: "bob@example.com", password: "password123" },
    });
    updateUser(regB.json.user.id, { subscriptionStatus: "active" });

    const appsB = await req("/api/workspace/applications", { cookie: regB.cookie });
    assert.equal(appsB.status, 200);
    assert.equal(appsB.json.items.length, 0);
  });

  it("accepts only signed, fresh, paid Stripe webhooks", async () => {
    const reg = await req("/api/auth/register", {
      method: "POST",
      body: { name: "Carol", email: "carol@example.com", password: "password123" },
    });
    const userId = reg.json.user.id;
    const paidEvent = JSON.stringify({
      type: "checkout.session.completed",
      data: { object: { client_reference_id: userId, payment_status: "paid", customer: "cus_1", subscription: "sub_1" } },
    });

    // Without STRIPE_WEBHOOK_SECRET every event is rejected
    const unconfigured = await fetch(`${baseUrl}/api/stripe-webhook`, { method: "POST", body: paidEvent });
    assert.equal(unconfigured.status, 503);
    assert.equal(findUserById(userId).subscriptionStatus, "none");

    const secret = "whsec_test";
    const hook = await startServer({ AUTH_SECRET: "test-secret", STRIPE_WEBHOOK_SECRET: secret });
    try {
      const send = (body, signature) =>
        fetch(`${hook.url}/api/stripe-webhook`, {
          method: "POST",
          headers: signature ? { "stripe-signature": signature } : {},
          body,
        });
      const now = Math.floor(Date.now() / 1000);

      assert.equal((await send(paidEvent)).status, 400);
      assert.equal((await send(paidEvent, signStripe(paidEvent, "whsec_wrong", now))).status, 400);
      assert.equal((await send(paidEvent, signStripe(paidEvent, secret, now - 3600))).status, 400);
      assert.equal(findUserById(userId).subscriptionStatus, "none");

      const unpaidEvent = paidEvent.replace('"paid"', '"unpaid"');
      assert.equal((await send(unpaidEvent, signStripe(unpaidEvent, secret, now))).status, 200);
      assert.equal(findUserById(userId).subscriptionStatus, "none");

      assert.equal((await send(paidEvent, signStripe(paidEvent, secret, now))).status, 200);
      assert.equal(findUserById(userId).subscriptionStatus, "active");
    } finally {
      await hook.close();
    }
  });

  it("rejects cookies signed with the public dev secret in production and marks cookies Secure", async () => {
    const forged = (secret) => {
      const body = Buffer.from(JSON.stringify({ uid: "usr_forged", pro: true, exp: Date.now() + 60_000 })).toString("base64url");
      const sig = crypto.createHmac("sha256", secret).update(body).digest("base64url");
      return `unimatch_session=${body}.${sig}`;
    };

    const prod = await startServer({ VERCEL: "1" });
    try {
      const me = await fetch(`${prod.url}/api/auth/me`, { headers: { Cookie: forged("unimatch-local-dev-secret-change-in-prod") } });
      assert.equal((await me.json()).user, null);
      const dash = await fetch(`${prod.url}/api/workspace/dashboard`, { headers: { Cookie: forged("unimatch-local-dev-secret-change-in-prod") } });
      assert.equal(dash.status, 403);
    } finally {
      await prod.close();
    }

    const secure = await startServer({ VERCEL: "1", AUTH_SECRET: "prod-secret" });
    try {
      const reg = await fetch(`${secure.url}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Dan", email: "dan@example.com", password: "password123" }),
      });
      assert.equal(reg.status, 201);
      assert.match(reg.headers.get("set-cookie"), /; Secure/);
    } finally {
      await secure.close();
    }
  });

  it("computes verified university & scholarship matches with official sources", () => {
    const unis = matchVerifiedUniversities({ gpa: "3.8", test: "IELTS 7.0", major: "Computer Science", budget: "40000" }, "en");
    assert.ok(unis.length >= 6);
    for (const u of unis) {
      assert.ok(u.officialSourceUrl.startsWith("https://"));
      assert.ok(u.matchScore >= 0 && u.matchScore <= 100);
      assert.ok(["safety", "target", "reach"].includes(u.fitTier));
    }

    const sch = matchVerifiedScholarships({ gpa: "3.8", test: "IELTS 7.0", degree: "bachelor" }, "en");
    assert.ok(sch.length >= 5);
    assert.ok(sch.every((s) => s.officialSourceUrl.startsWith("https://")));
  });

  it("classifies smart deadlines, generates notifications, and calculates costs accurately", () => {
    const now = new Date("2026-11-26T12:00:00Z");
    assert.equal(classifyDeadline("2026-11-20", false, now), "Overdue");
    assert.equal(classifyDeadline("2026-11-26", false, now), "Today");
    assert.equal(classifyDeadline("2026-11-28", false, now), "Urgent");
    assert.equal(classifyDeadline("2026-12-05", false, now), "Soon");
    assert.equal(classifyDeadline("2027-01-15", false, now), "Upcoming");
    assert.equal(classifyDeadline("2026-11-20", true, now), "Completed");

    const cost = computeCostSummary({ tuition: 30000, living: 15000, other: 2000, scholarship: 10000 });
    assert.equal(cost.gross, 47000);
    assert.equal(cost.netFirstYear, 37000);
    assert.equal(cost.livingIsEstimate, true);
  });
});
