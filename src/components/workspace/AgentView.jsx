import { useEffect, useRef, useState } from "react";
import { Bot, CheckCircle2, ExternalLink, Loader2, Send, Wrench, XCircle } from "lucide-react";
import { apiFetch } from "./api.js";

const TOOL_LABELS = {
  get_profile: { en: "Read your profile", ru: "Прочитал профиль" },
  search_universities: { en: "Searched verified universities", ru: "Искал в каталоге вузов" },
  get_university: { en: "Opened university details", ru: "Открыл данные вуза" },
  find_scholarships: { en: "Searched scholarships", ru: "Искал стипендии" },
  estimate_cost: { en: "Estimated cost", ru: "Рассчитал стоимость" },
  get_my_plan: { en: "Checked your plan", ru: "Посмотрел твой план" },
  add_deadline: { en: "Added a deadline", ru: "Добавил дедлайн" },
  save_university: { en: "Saved a university", ru: "Сохранил вуз" },
};

function formatArgs(args) {
  return Object.entries(args || {})
    .filter(([, value]) => value !== "" && value != null)
    .map(([key, value]) => `${key}: ${value}`)
    .join(", ");
}

function renderInline(text) {
  return text.split(/(\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/g).map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) return <em key={i}>{part.slice(1, -1)}</em>;
    return part;
  });
}

// Minimal Markdown for agent answers: headings, bullet lists and bold, rendered as React elements.
function AgentAnswer({ text }) {
  const blocks = [];
  let list = null;
  text.split("\n").forEach((line, i) => {
    const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
    if (bullet) {
      if (!list) {
        list = [];
        blocks.push(<ul key={`ul-${i}`} className="list-disc space-y-1 pl-5">{list}</ul>);
      }
      list.push(<li key={i}>{renderInline(bullet[1])}</li>);
      return;
    }
    list = null;
    const heading = line.match(/^#{1,4}\s+(.*)$/);
    if (heading) blocks.push(<p key={i} className="pt-1 font-bold">{renderInline(heading[1])}</p>);
    else if (line.trim()) blocks.push(<p key={i}>{renderInline(line)}</p>);
  });
  return <div className="space-y-2">{blocks}</div>;
}

export default function AgentView({ lang, onRefresh }) {
  const isEn = lang === "en";
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const endRef = useRef(null);

  const suggestions = isEn
    ? [
        "Which universities fit my profile best and why?",
        "Compare the first-year cost of my top 2 options with scholarships.",
        "Find scholarships in Canada and add the nearest deadline to my plan.",
      ]
    : [
        "Какие вузы лучше всего подходят под мой профиль и почему?",
        "Сравни стоимость первого года в двух лучших вариантах с учётом стипендий.",
        "Найди стипендии в Канаде и добавь ближайший дедлайн в мой план.",
      ];

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, busy]);

  async function send(text) {
    const message = text.trim();
    if (!message || busy) return;
    const history = messages.map((m) => ({ role: m.role, text: m.text }));
    setMessages((prev) => [...prev, { role: "user", text: message }]);
    setInput("");
    setError("");
    setBusy(true);
    try {
      const data = await apiFetch("/api/workspace/agent", {
        method: "POST",
        body: JSON.stringify({ message, history, lang }),
      });
      setMessages((prev) => [...prev, { role: "assistant", text: data.reply, steps: data.steps || [], sources: data.sources || [] }]);
      if (data.changedWorkspace) onRefresh?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-4">
      <div className="rounded-3xl border border-border bg-card p-6 shadow-soft">
        <div className="flex items-start gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-accent text-accent-foreground">
            <Bot className="h-5 w-5" />
          </span>
          <div>
            <h2 className="text-lg font-bold">{isEn ? "AI Admissions Advisor" : "AI-советник по поступлению"}</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              {isEn
                ? "An agent that searches the verified catalog, scholarships and costs, checks your plan and can add deadlines or save universities when you ask. Each answer shows the steps it took."
                : "Агент сам ищет по проверенному каталогу вузов, стипендиям и стоимости, смотрит твой план и по просьбе добавляет дедлайны или сохраняет вузы. Под каждым ответом видно, какие шаги он сделал."}
            </p>
          </div>
        </div>

        <div className="mt-5 max-h-[32rem] space-y-4 overflow-y-auto pr-1">
          {messages.length === 0 && (
            <div className="flex flex-wrap gap-2">
              {suggestions.map((s) => (
                <button
                  key={s}
                  onClick={() => send(s)}
                  className="rounded-full border border-border bg-background px-4 py-2 text-left text-xs font-semibold hover:bg-secondary"
                >
                  {s}
                </button>
              ))}
            </div>
          )}

          {messages.map((m, i) =>
            m.role === "user" ? (
              <div key={i} className="ml-auto max-w-[85%] rounded-2xl bg-brand px-4 py-3 text-sm text-brand-foreground">
                {m.text}
              </div>
            ) : (
              <div key={i} className="max-w-[92%] space-y-2">
                {m.steps?.length > 0 && (
                  <ul className="space-y-1 rounded-2xl border border-border bg-background p-3 text-xs text-muted-foreground">
                    {m.steps.map((s, j) => {
                      const label = TOOL_LABELS[s.tool]?.[lang] || s.tool;
                      const args = formatArgs(s.args);
                      return (
                        <li key={j} className="flex items-start gap-1.5">
                          {s.ok ? (
                            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-brand" />
                          ) : (
                            <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
                          )}
                          <span>
                            <Wrench className="mr-1 inline h-3 w-3" />
                            {label}
                            {args && <span className="opacity-70"> ({args})</span>}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
                <div className="rounded-2xl border border-border bg-secondary px-4 py-3 text-sm">
                  <AgentAnswer text={m.text} />
                  {m.sources?.length > 0 && (
                    <div className="mt-3 border-t border-border pt-3">
                      <p className="text-xs font-semibold text-muted-foreground">
                        {isEn ? "Official sources (verified catalog)" : "Официальные источники (проверенный каталог)"}
                      </p>
                      <ul className="mt-1 space-y-1">
                        {m.sources.map((src) => (
                          <li key={src.url}>
                            <a
                              href={src.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-xs font-semibold text-brand hover:underline"
                            >
                              <ExternalLink className="h-3 w-3" /> {src.title}
                            </a>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              </div>
            ),
          )}

          {busy && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> {isEn ? "The advisor is working..." : "Советник работает..."}
            </div>
          )}
          <div ref={endRef} />
        </div>

        {error && (
          <p className="mt-4 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p>
        )}

        <form
          className="mt-4 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            send(input);
          }}
        >
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            maxLength={2000}
            placeholder={isEn ? "Ask about universities, scholarships, costs or deadlines..." : "Спроси о вузах, стипендиях, стоимости или дедлайнах..."}
            className="w-full rounded-xl border border-input bg-background px-3 py-2 text-sm outline-none focus:border-brand"
          />
          <button
            type="submit"
            disabled={busy || !input.trim()}
            className="inline-flex items-center gap-1.5 rounded-full bg-brand px-5 py-2.5 text-sm font-semibold text-brand-foreground disabled:opacity-50"
          >
            <Send className="h-4 w-4" /> {isEn ? "Send" : "Отправить"}
          </button>
        </form>
        <p className="mt-3 text-xs text-muted-foreground">
          {isEn
            ? "The advisor uses verified data but does not guarantee admission. Always confirm details on official university websites."
            : "Советник опирается на проверенные данные, но не гарантирует поступление. Всегда сверяй детали на официальных сайтах вузов."}
        </p>
      </div>
    </section>
  );
}
