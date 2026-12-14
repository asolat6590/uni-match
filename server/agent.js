import { explainGeminiError, fail } from "./gemini.js";
import { matchVerifiedScholarships, matchVerifiedUniversities, scoreUniversity } from "./matcher.js";
import { VERIFIED_UNIVERSITIES } from "./verifiedData.js";

// The model may chain several tool calls; the last step is forced to answer in text.
export const MAX_AGENT_STEPS = 6;
const MAX_WRITES_PER_RUN = 5;
const MAX_HISTORY = 10;

const TOOL_DECLARATIONS = [
  {
    name: "get_profile",
    description: "Returns the student's saved profile (GPA, English test, major, preferred country, budget, degree).",
    parameters: { type: "OBJECT", properties: {} },
  },
  {
    name: "search_universities",
    description:
      "Searches the verified university catalog and scores each university against the student's profile. Optional filters override the saved profile for this search.",
    parameters: {
      type: "OBJECT",
      properties: {
        country: { type: "STRING", description: "Country name in English or Russian, e.g. Canada." },
        major: { type: "STRING", description: "Field of study, e.g. Computer Science." },
        maxBudgetUsd: { type: "NUMBER", description: "Maximum yearly budget in USD (tuition + living)." },
        degree: { type: "STRING", enum: ["bachelor", "master"] },
        limit: { type: "INTEGER", description: "How many results to return, 1-8." },
      },
    },
  },
  {
    name: "get_university",
    description: "Returns verified details for one university: requirements, required documents, deadlines, tuition, official source.",
    parameters: {
      type: "OBJECT",
      properties: { universityId: { type: "STRING", description: "Id from search_universities, e.g. toronto." } },
      required: ["universityId"],
    },
  },
  {
    name: "find_scholarships",
    description: "Finds verified scholarships ranked by fit with the student's profile.",
    parameters: {
      type: "OBJECT",
      properties: {
        country: { type: "STRING" },
        universityId: { type: "STRING" },
        limit: { type: "INTEGER", description: "1-8." },
      },
    },
  },
  {
    name: "estimate_cost",
    description: "Estimates first-year cost at a university from verified tuition and an estimated living cost, minus an optional scholarship.",
    parameters: {
      type: "OBJECT",
      properties: {
        universityId: { type: "STRING" },
        scholarshipUsd: { type: "NUMBER", description: "Expected scholarship per year in USD, 0 if none." },
      },
      required: ["universityId"],
    },
  },
  {
    name: "get_my_plan",
    description: "Returns the student's current applications, saved universities and upcoming deadlines in their workspace.",
    parameters: { type: "OBJECT", properties: {} },
  },
  {
    name: "add_deadline",
    description:
      "Adds a deadline to the student's workspace. Use ONLY when the student explicitly asks to add or track a deadline.",
    parameters: {
      type: "OBJECT",
      properties: {
        title: { type: "STRING" },
        date: { type: "STRING", description: "YYYY-MM-DD" },
        universityName: { type: "STRING" },
      },
      required: ["title", "date"],
    },
  },
  {
    name: "save_university",
    description: "Saves a university to the student's shortlist. Use ONLY when the student explicitly asks to save it.",
    parameters: {
      type: "OBJECT",
      properties: { universityId: { type: "STRING" } },
      required: ["universityId"],
    },
  },
];

const WRITE_TOOLS = new Set(["add_deadline", "save_university"]);

function systemInstruction(lang, today) {
  return [
    "You are UniMatch Advisor, an AI agent that helps a student plan admission to universities abroad.",
    `Today is ${today}. Deadlines before today have passed (tool results mark them as passed): say so clearly and never add a passed deadline to the plan.`,
    "Use the tools to get facts. Every number, requirement, deadline and link you mention must come from a tool result: never invent or round them.",
    "Living costs and scholarship amounts marked as estimates must be called estimates.",
    "Do not write URLs or links: the official source links from tool results are shown to the student automatically under your answer.",
    "Use search filters only when the student asked for them or they are in the profile: never invent a country, major or budget.",
    "Never promise or estimate the probability of admission: fit scores describe profile alignment only. Remind the student to confirm details on official websites.",
    "Only call add_deadline or save_university when the student explicitly asks to add, track or save something.",
    "If data is not in the verified catalog, say so plainly.",
    "Keep answers concise and structured with short lists.",
    lang === "en" ? "Answer in English." : "Отвечай на русском языке.",
  ].join("\n");
}

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function matchesCountry(uni, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return true;
  return [uni.country.en, uni.country.ru].some((c) => c.toLowerCase().includes(q) || q.includes(c.toLowerCase()));
}

function findUniversity(id) {
  return VERIFIED_UNIVERSITIES.find((u) => u.id === String(id || "").trim().toLowerCase()) || null;
}

function markDeadlines(deadlines, today) {
  return (deadlines || []).map((d) => ({ ...d, passed: Boolean(d.date) && d.date < today }));
}

function compactUniversity(u, today) {
  return {
    id: u.id,
    name: u.name,
    country: u.country,
    city: u.city,
    rank: u.rank,
    matchScore: u.matchScore,
    fitTier: u.fitTier,
    tuitionAnnualUsd: u.tuitionAnnualUsd,
    livingAnnualUsdEstimate: u.livingAnnualUsdEstimate,
    minGpa: u.minGpa,
    minIelts: u.minIelts,
    deadlines: markDeadlines(u.deadlines, today),
    reasons: u.reasons.slice(0, 2),
    missingRequirements: u.missingRequirements,
    officialSourceUrl: u.officialSourceUrl,
  };
}

function stem(word) {
  return String(word || "").trim().toLowerCase().slice(0, 5);
}

// Models tend to add a country filter nobody asked for. Apply it only when the country is in the
// profile or the student named it (a 5-letter stem tolerates Russian case endings: "Канаде").
function countryRequested(country, profile, conversation) {
  const query = String(country || "").trim();
  if (!query) return false;
  if (profile.country && stem(profile.country) === stem(query)) return true;
  if (conversation.includes(stem(query))) return true;
  return VERIFIED_UNIVERSITIES.some(
    (u) => matchesCountry(u, query) && [u.country.en, u.country.ru].some((c) => conversation.includes(stem(c))),
  );
}

const IGNORED_COUNTRY_NOTE = "Country filter ignored: the student did not ask for this country. Results cover all countries.";

function buildTools({ profile, lang, store, conversation = "", today }) {
  let writes = 0;

  function countryFilter(args) {
    if (args.country && countryRequested(args.country, profile, conversation)) return { country: String(args.country) };
    return { country: profile.country || "", ignored: Boolean(args.country) };
  }

  function guardWrite() {
    writes += 1;
    if (writes > MAX_WRITES_PER_RUN) throw new Error("Too many workspace changes in one request.");
  }

  return {
    get_profile() {
      return { profile };
    },

    search_universities(args) {
      const query = { ...profile };
      if (args.major) query.major = String(args.major);
      if (args.degree) query.degree = String(args.degree);
      if (args.maxBudgetUsd) query.budget = String(args.maxBudgetUsd);
      const filter = countryFilter(args);
      if (filter.country) query.country = filter.country;
      const allowed = new Set(VERIFIED_UNIVERSITIES.filter((u) => matchesCountry(u, filter.country)).map((u) => u.id));
      const limit = clampInt(args.limit, 1, 8, 5);
      const results = matchVerifiedUniversities(query, lang).filter((u) => allowed.has(u.id));
      return {
        totalInCatalog: VERIFIED_UNIVERSITIES.length,
        results: results.slice(0, limit).map((u) => compactUniversity(u, today)),
        note: filter.ignored
          ? IGNORED_COUNTRY_NOTE
          : results.length === 0
            ? "No verified universities match this country filter."
            : undefined,
      };
    },

    get_university(args) {
      const uni = findUniversity(args.universityId);
      if (!uni) return { error: "not_found", knownIds: VERIFIED_UNIVERSITIES.map((u) => u.id) };
      const scored = scoreUniversity(profile, uni, lang);
      return {
        ...compactUniversity(scored, today),
        tuitionDisplay: scored.tuitionDisplay,
        majors: scored.majors,
        requirements: scored.requirements,
        requiredDocuments: scored.requiredDocuments,
        livingIsEstimate: true,
      };
    },

    find_scholarships(args) {
      const query = { ...profile };
      const filter = countryFilter(args);
      if (filter.country) query.country = filter.country;
      const allowed = new Set(VERIFIED_UNIVERSITIES.filter((u) => matchesCountry(u, filter.country)).map((u) => u.id));
      const limit = clampInt(args.limit, 1, 8, 5);
      let results = matchVerifiedScholarships(query, lang).filter((s) => allowed.has(s.universityId));
      if (args.universityId) results = results.filter((s) => s.universityId === String(args.universityId));
      return {
        note: filter.ignored ? IGNORED_COUNTRY_NOTE : undefined,
        results: results.slice(0, limit).map((s) => ({
          id: s.id,
          title: s.title,
          universityId: s.universityId,
          universityName: s.universityName,
          country: s.country,
          amountDisplay: s.amountDisplay,
          amountUsdEstimate: s.amountUsdEstimate,
          isEstimateAmount: s.isEstimateAmount,
          deadline: s.deadline,
          deadlinePassed: Boolean(s.rawDeadline) && s.rawDeadline < today,
          eligibility: s.eligibility,
          matchScore: s.matchScore,
          officialSourceUrl: s.officialSourceUrl,
        })),
      };
    },

    estimate_cost(args) {
      const uni = findUniversity(args.universityId);
      if (!uni) return { error: "not_found", knownIds: VERIFIED_UNIVERSITIES.map((u) => u.id) };
      const summary = store.costSummary({
        tuition: uni.tuitionAnnualUsd,
        living: uni.livingAnnualUsdEstimate,
        scholarship: args.scholarshipUsd || 0,
      });
      return { universityId: uni.id, universityName: uni.name, currency: "USD", ...summary, tuitionDisplay: uni.tuitionDisplay };
    },

    get_my_plan() {
      return store.getPlan();
    },

    add_deadline(args) {
      const title = String(args.title || "").trim().slice(0, 160);
      const date = String(args.date || "").trim();
      if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) {
        return { error: "invalid", message: "title and a valid YYYY-MM-DD date are required" };
      }
      if (date < today) {
        return { error: "date_in_past", message: `${date} is before today (${today}); passed deadlines are not added` };
      }
      guardWrite();
      const item = store.addDeadline({ title, date, universityName: String(args.universityName || "").slice(0, 160) });
      return { added: true, id: item.id, title: item.title, date: item.date };
    },

    save_university(args) {
      const uni = findUniversity(args.universityId);
      if (!uni) return { error: "not_found", knownIds: VERIFIED_UNIVERSITIES.map((u) => u.id) };
      guardWrite();
      return store.saveUniversity(uni);
    },
  };
}

// Links are taken from tool results, never from model text, so a mangled or invented URL can't reach the student.
function collectSources(value, sources) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectSources(item, sources);
    return;
  }
  if (typeof value.officialSourceUrl === "string" && value.officialSourceUrl.startsWith("https://")) {
    const title = value.title || value.name || value.universityName || value.officialSourceUrl;
    if (!sources.some((s) => s.url === value.officialSourceUrl)) sources.push({ title, url: value.officialSourceUrl });
  }
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") collectSources(child, sources);
  }
}

function mentions(reply, title) {
  const text = reply.toLowerCase();
  const name = String(title || "").toLowerCase();
  const base = name.replace(/\s*\(.*\)\s*$/, "").trim();
  const abbr = (name.match(/\(([^)]+)\)/) || [])[1];
  return text.includes(base) || Boolean(abbr && text.includes(abbr));
}

// Show only the sources the answer actually talks about; fall back to the first few if none match.
function relevantSources(sources, reply) {
  const mentioned = sources.filter((s) => mentions(reply, s.title));
  return (mentioned.length > 0 ? mentioned : sources.slice(0, 3)).slice(0, 8);
}

export function stripLinks(text) {
  return text
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|www\.)[^)\s]*\)/g, "$1")
    .replace(/\(?(?:https?:\/\/|www\.)[^\s)\]]*[^\s)\].,;:!?]\)?/g, "")
    .replace(/[ \t]+([.,;:!?])/g, "$1")
    .replace(/[ \t]{2,}/g, " ");
}

function normalizeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.text === "string" && m.text.trim())
    .slice(-MAX_HISTORY)
    .map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.text.slice(0, 2000) }] }));
}

const RETRY_STATUSES = new Set([500, 503]);
const MAX_RETRIES = 2;

async function callGeminiWithTools({ apiKey, model, lang, system, contents, allowTools, fetchImpl, retryDelayMs }) {
  const request = {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents,
      tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
      toolConfig: { functionCallingConfig: { mode: allowTools ? "AUTO" : "NONE" } },
      generationConfig: { temperature: 0.3, maxOutputTokens: 4096 },
    }),
  };
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  let response;
  let bodyText = "";
  for (let attempt = 0; ; attempt += 1) {
    response = await fetchImpl(url, { ...request, signal: AbortSignal.timeout(45000) });
    bodyText = await response.text();
    // Gemini returns 503 when the model is temporarily overloaded: retry with a short backoff.
    if (response.ok || !RETRY_STATUSES.has(response.status) || attempt >= MAX_RETRIES) break;
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs * (attempt + 1)));
  }
  if (!response.ok) {
    const error = RETRY_STATUSES.has(response.status)
      ? fail(
          503,
          "overloaded",
          lang === "en"
            ? "Gemini is overloaded right now. Please try again in a minute."
            : "Gemini сейчас перегружен. Попробуй ещё раз через минуту.",
        )
      : explainGeminiError(response.status, bodyText, lang);
    error.detail = bodyText.slice(0, 500);
    throw error;
  }
  try {
    return JSON.parse(bodyText);
  } catch {
    throw fail(502, "bad_json", lang === "en" ? "The AI returned an unreadable response." : "AI вернул нечитаемый ответ.");
  }
}

// store: { getPlan, addDeadline, saveUniversity, costSummary } scoped to the current user.
export async function runAgent({
  message,
  history = [],
  profile = {},
  lang = "ru",
  env = {},
  store,
  fetchImpl = fetch,
  retryDelayMs = 1000,
  now = new Date(),
}) {
  const isEn = lang === "en";
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) {
    throw fail(500, "missing_key", isEn ? "Add GEMINI_API_KEY to .env and restart the server." : "Добавь GEMINI_API_KEY в .env и перезапусти сервер.");
  }
  const text = String(message || "").trim().slice(0, 2000);
  if (!text) throw fail(400, "invalid", isEn ? "Type a question for the advisor." : "Напиши вопрос советнику.");

  const model = String(env.GEMINI_MODEL || "gemini-2.5-flash").slice(0, 80);
  const conversation = [
    ...(Array.isArray(history) ? history.filter((m) => m?.role === "user").map((m) => String(m.text || "")) : []),
    text,
  ]
    .join("\n")
    .toLowerCase();
  const today = now.toISOString().slice(0, 10);
  const system = systemInstruction(lang, today);
  const tools = buildTools({ profile, lang, store, conversation, today });
  const contents = [...normalizeHistory(history), { role: "user", parts: [{ text }] }];
  const steps = [];
  const sources = [];
  let changedWorkspace = false;

  for (let step = 0; step < MAX_AGENT_STEPS; step += 1) {
    const allowTools = step < MAX_AGENT_STEPS - 1;
    const payload = await callGeminiWithTools({ apiKey, model, lang, system, contents, allowTools, fetchImpl, retryDelayMs });
    const content = payload?.candidates?.[0]?.content;
    const parts = content?.parts || [];
    const calls = parts.filter((p) => p.functionCall);

    if (calls.length === 0 || !allowTools) {
      const reply = parts
        .filter((p) => p.text && !p.thought)
        .map((p) => p.text)
        .join("\n")
        .trim();
      if (!reply) throw fail(502, "empty", isEn ? "The AI returned an empty answer. Try again." : "AI вернул пустой ответ. Попробуй ещё раз.");
      const cleanReply = stripLinks(reply).trim();
      return { reply: cleanReply, steps, sources: relevantSources(sources, cleanReply), changedWorkspace };
    }

    // Echo the model turn back unchanged: Gemini needs its function calls (and thought signatures) in context.
    contents.push({ role: "model", parts });
    const responses = [];
    for (const part of calls) {
      const { name, args = {}, id } = part.functionCall;
      let result;
      try {
        const tool = tools[name];
        result = tool ? await tool(args) : { error: "unknown_tool" };
      } catch (err) {
        result = { error: "tool_failed", message: err.message };
      }
      if (WRITE_TOOLS.has(name) && !result?.error) changedWorkspace = true;
      collectSources(result, sources);
      steps.push({ tool: name, args, ok: !result?.error });
      responses.push({ functionResponse: { ...(id ? { id } : {}), name, response: result } });
    }
    contents.push({ role: "user", parts: responses });
  }

  throw fail(502, "agent_loop", isEn ? "The advisor could not finish. Try a simpler question." : "Советник не смог закончить. Попробуй вопрос попроще.");
}
