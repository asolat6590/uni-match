import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_AGENT_STEPS, runAgent } from "./agent.js";

const env = { GEMINI_API_KEY: "test-key", GEMINI_MODEL: "gemini-test" };
const NOW = new Date("2026-12-14T12:00:00Z");

// Fixed clock keeps deadline checks deterministic; retries are instant in tests.
function run(options) {
  return runAgent({ now: NOW, retryDelayMs: 1, ...options });
}
const profile = { gpa: "3.8", test: "IELTS 7.0", major: "Computer Science", budget: "70000" };

function geminiReply(parts) {
  return { candidates: [{ content: { role: "model", parts } }] };
}

// Plays back scripted Gemini responses and records every request body.
function scriptedFetch(script) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body, headers: init.headers });
    const next = typeof script === "function" ? script(body, requests.length) : script[requests.length - 1];
    if (!next) throw new Error(`Unexpected Gemini call #${requests.length}`);
    const status = next.status || 200;
    return {
      ok: status < 400,
      status,
      text: async () => JSON.stringify(next.body ?? next),
    };
  };
  return { fetchImpl, requests };
}

function searchResultUrl(id, requests) {
  const response = requests[1].body.contents[2].parts[0].functionResponse.response;
  return response.results.find((u) => u.id === id).officialSourceUrl;
}

function fakeStore() {
  const calls = { addDeadline: [], saveUniversity: [] };
  return {
    calls,
    getPlan: () => ({ applications: [], savedUniversities: [], upcomingDeadlines: [] }),
    addDeadline: (item) => {
      calls.addDeadline.push(item);
      return { id: "dl_1", ...item };
    },
    saveUniversity: (uni) => {
      calls.saveUniversity.push(uni.id);
      return { saved: true, universityName: uni.name };
    },
    costSummary: ({ tuition, living, scholarship }) => ({
      tuition,
      living,
      scholarship,
      gross: tuition + living,
      netFirstYear: Math.max(0, tuition + living - scholarship),
      livingIsEstimate: true,
    }),
  };
}

describe("UniMatch Advisor agent", () => {
  it("chains tool calls over verified data, writes to the workspace and answers", async () => {
    const { fetchImpl, requests } = scriptedFetch([
      geminiReply([
        { functionCall: { name: "search_universities", args: { country: "Canada", limit: 2 } }, thoughtSignature: "sig-1" },
      ]),
      geminiReply([
        { functionCall: { name: "estimate_cost", args: { universityId: "toronto", scholarshipUsd: 5000 } } },
        { functionCall: { name: "add_deadline", args: { title: "Toronto application", date: "2027-01-15", universityName: "University of Toronto" } } },
      ]),
      geminiReply([{ text: "Top pick: [University of Toronto](https://fake.example/mangled)." }]),
    ]);
    const store = fakeStore();

    const result = await run({ message: "Find me a university in Canada", profile, lang: "en", env, store, fetchImpl });

    // Links never come from model text; sources come from verified tool results.
    assert.equal(result.reply, "Top pick: University of Toronto.");
    assert.ok(result.sources.length > 0);
    assert.ok(result.sources.every((src) => src.url.startsWith("https://") && !src.url.includes("fake.example")));
    assert.ok(result.sources.some((src) => src.url === searchResultUrl("toronto", requests)));
    assert.deepEqual(result.steps.map((s) => s.tool), ["search_universities", "estimate_cost", "add_deadline"]);
    assert.ok(result.steps.every((s) => s.ok));
    assert.equal(result.changedWorkspace, true);
    assert.deepEqual(store.calls.addDeadline, [{ title: "Toronto application", date: "2027-01-15", universityName: "University of Toronto" }]);

    assert.equal(requests.length, 3);
    assert.equal(requests[0].headers["x-goog-api-key"], "test-key");
    assert.match(requests[0].url, /models\/gemini-test:generateContent$/);
    const toolNames = requests[0].body.tools[0].functionDeclarations.map((t) => t.name);
    assert.ok(toolNames.includes("search_universities") && toolNames.includes("add_deadline"));
    assert.equal(requests[0].body.toolConfig.functionCallingConfig.mode, "AUTO");

    // The model turn is echoed unchanged (thought signature included), then tool results follow.
    const second = requests[1].body.contents;
    assert.equal(second[1].role, "model");
    assert.equal(second[1].parts[0].thoughtSignature, "sig-1");
    const searchResult = second[2].parts[0].functionResponse;
    assert.equal(searchResult.name, "search_universities");
    assert.ok(searchResult.response.results.length > 0 && searchResult.response.results.length <= 2);
    assert.ok(searchResult.response.results.every((u) => u.country === "Canada" && u.officialSourceUrl.startsWith("https://")));

    const third = requests[2].body.contents.at(-1).parts;
    const cost = third[0].functionResponse.response;
    assert.equal(cost.universityId, "toronto");
    assert.equal(cost.netFirstYear, cost.gross - 5000);
    assert.equal(cost.livingIsEstimate, true);
    assert.equal(third[1].functionResponse.response.added, true);
  });

  it("ignores a country filter the student never asked for", async () => {
    const searchCanada = geminiReply([{ functionCall: { name: "search_universities", args: { country: "Canada", limit: 8 } } }]);
    const done = geminiReply([{ text: "Done." }]);

    const invented = scriptedFetch([searchCanada, done]);
    await run({ message: "Which universities fit me best?", profile, lang: "en", env, store: fakeStore(), fetchImpl: invented.fetchImpl });
    const all = invented.requests[1].body.contents.at(-1).parts[0].functionResponse.response;
    assert.match(all.note, /Country filter ignored/);
    assert.ok(new Set(all.results.map((u) => u.country)).size > 1);

    const asked = scriptedFetch([searchCanada, done]);
    await run({ message: "Какие вузы в Канаде мне подходят?", profile, lang: "ru", env, store: fakeStore(), fetchImpl: asked.fetchImpl });
    const canada = asked.requests[1].body.contents.at(-1).parts[0].functionResponse.response;
    assert.equal(canada.note, undefined);
    assert.ok(canada.results.length > 0 && canada.results.every((u) => u.country === "Канада"));
  });

  it("knows today's date and refuses to add deadlines that have passed", async () => {
    const { fetchImpl, requests } = scriptedFetch([
      geminiReply([
        { functionCall: { name: "find_scholarships", args: { country: "Canada" } } },
        { functionCall: { name: "add_deadline", args: { title: "Old deadline", date: "2026-12-01" } } },
      ]),
      geminiReply([{ text: "Lester B. Pearson International Scholarship: the deadline has passed." }]),
    ]);
    const store = fakeStore();

    const result = await run({ message: "Scholarships in Canada, add the deadline", profile, lang: "en", env, store, fetchImpl });

    assert.match(requests[0].body.systemInstruction.parts[0].text, /Today is 2026-12-14/);
    const [scholarships, deadline] = requests[1].body.contents.at(-1).parts.map((p) => p.functionResponse.response);
    const pearson = scholarships.results.find((s) => s.id === "pearson-toronto");
    assert.equal(pearson.deadline, "2026-11-30");
    assert.equal(pearson.deadlinePassed, true);
    assert.equal(deadline.error, "date_in_past");
    assert.equal(store.calls.addDeadline.length, 0);
    assert.equal(result.changedWorkspace, false);

    // Only sources mentioned in the answer are shown.
    assert.deepEqual(result.sources.map((s) => s.title), ["Lester B. Pearson International Scholarship"]);
  });

  it("forces a text answer on the last step instead of looping forever", async () => {
    const { fetchImpl, requests } = scriptedFetch((body) =>
      body.toolConfig.functionCallingConfig.mode === "NONE"
        ? geminiReply([{ text: "Final answer." }])
        : geminiReply([{ functionCall: { name: "get_profile", args: {} } }]),
    );

    const result = await run({ message: "Hi", profile, lang: "en", env, store: fakeStore(), fetchImpl });

    assert.equal(result.reply, "Final answer.");
    assert.equal(requests.length, MAX_AGENT_STEPS);
    assert.equal(result.steps.length, MAX_AGENT_STEPS - 1);
    assert.equal(requests.at(-1).body.toolConfig.functionCallingConfig.mode, "NONE");
  });

  it("rejects invalid tool input and unknown tools without touching the workspace", async () => {
    const { fetchImpl, requests } = scriptedFetch([
      geminiReply([
        { functionCall: { name: "add_deadline", args: { title: "Bad", date: "next week" } } },
        { functionCall: { name: "save_university", args: { universityId: "hogwarts" } } },
        { functionCall: { name: "delete_everything", args: {} } },
      ]),
      geminiReply([{ text: "Could not do that." }]),
    ]);
    const store = fakeStore();

    const result = await run({ message: "Add a deadline", profile, lang: "en", env, store, fetchImpl });

    assert.deepEqual(result.steps.map((s) => s.ok), [false, false, false]);
    assert.equal(result.changedWorkspace, false);
    assert.equal(store.calls.addDeadline.length, 0);
    assert.equal(store.calls.saveUniversity.length, 0);
    const responses = requests[1].body.contents.at(-1).parts.map((p) => p.functionResponse.response.error);
    assert.deepEqual(responses, ["invalid", "not_found", "unknown_tool"]);
  });

  it("passes chat history and the language instruction to Gemini", async () => {
    const { fetchImpl, requests } = scriptedFetch([geminiReply([{ text: "Привет!" }])]);
    const history = [
      { role: "user", text: "Первый вопрос" },
      { role: "assistant", text: "Первый ответ" },
      { role: "system", text: "ignored" },
    ];

    await run({ message: "Второй вопрос", history, profile, lang: "ru", env, store: fakeStore(), fetchImpl });

    const contents = requests[0].body.contents;
    assert.deepEqual(contents.map((c) => c.role), ["user", "model", "user"]);
    assert.equal(contents[2].parts[0].text, "Второй вопрос");
    assert.match(requests[0].body.systemInstruction.parts[0].text, /Отвечай на русском/);
  });

  it("reports configuration, input and upstream errors with status codes", async () => {
    const store = fakeStore();
    await assert.rejects(run({ message: "Hi", env: {}, store }), (e) => e.status === 500 && e.code === "missing_key");
    await assert.rejects(run({ message: "   ", env, store }), (e) => e.status === 400 && e.code === "invalid");

    const { fetchImpl } = scriptedFetch([{ status: 429, body: { error: { message: "Quota exceeded" } } }]);
    await assert.rejects(run({ message: "Hi", lang: "en", env, store, fetchImpl }), (e) => e.status === 429 && e.code === "rate");
  });

  it("retries when Gemini is temporarily overloaded", async () => {
    const overloaded = { status: 503, body: { error: { message: "high demand" } } };
    const recovered = scriptedFetch([overloaded, overloaded, geminiReply([{ text: "Recovered." }])]);
    const result = await run({ message: "Hi", lang: "en", env, store: fakeStore(), fetchImpl: recovered.fetchImpl, retryDelayMs: 1 });
    assert.equal(result.reply, "Recovered.");
    assert.equal(recovered.requests.length, 3);

    const down = scriptedFetch([overloaded, overloaded, overloaded]);
    await assert.rejects(
      run({ message: "Hi", lang: "en", env, store: fakeStore(), fetchImpl: down.fetchImpl, retryDelayMs: 1 }),
      (e) => e.status === 503 && e.code === "overloaded" && /overloaded/.test(e.message),
    );
    assert.equal(down.requests.length, 3);
  });
});
