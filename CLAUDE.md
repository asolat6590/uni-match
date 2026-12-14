# UniMatch: правила проекта

UniMatch помогает студентам подобрать зарубежный университет. Лендинг с AI-подбором (Gemini) плюс платный кабинет (UniMatch Pro, Stripe) с заявками, дедлайнами, стипендиями, калькулятором стоимости и эссе-коучем. Интерфейс двуязычный: русский по умолчанию, английский вторым.

## Стек

- Фронтенд: React 19 + Vite 7, чистый JavaScript (JSX), без TypeScript.
- Стили: Tailwind CSS 4 через `@tailwindcss/vite`. Тема и цвета в `src/index.css` (`@theme inline` + CSS-переменные в `:root`).
- Иконки: только `lucide-react`.
- Бэкенд: Node.js (ESM, `"type": "module"`), голый `node:http` без Express. Один роутер `server/router.js` обслуживает три среды: dev-сервер Vite (middleware в `vite.config.js`), прод `server.js` и Vercel (`api/index.js`).
- Хранилище: JSON-файл `.data/unimatch.json` через `server/db.js` (на Vercel `/tmp/unimatch-data`). Базы данных нет.
- Внешние API: Gemini и Stripe вызываются через `fetch` напрямую, без SDK.
- Тесты: встроенный `node:test` и `node:assert/strict`.
- Деплой: Vercel (`vercel.json` переписывает `/api/*` на `api/index.js`).

## Команды

```
npm run dev                         # Vite на http://localhost:5173 (порт жёсткий)
npm run build                       # сборка в dist/
npm start                           # прод-сервер из dist/, порт PORT или 4173
node --test server/saas.test.mjs    # API, авторизация, Free/Premium, изоляция данных
node server/gemini.test.mjs         # нормализация ответов Gemini и catalogFit
node --test server/agent.test.mjs   # AI-советник: цикл инструментов, Gemini подменён, .data не трогает
```

Скрипта `npm test` нет. Запускай тестовые файлы по одному: `node --test server/` целиком зависает.
`saas.test.mjs` вызывает `resetDbForTests()` и **затирает `.data/unimatch.json`**. Перед запуском в рабочей копии с реальными данными сделай резервную копию этого файла или запускай из другой директории (путь к базе считается от `process.cwd()`).

## Структура

```
api/                 точки входа Vercel. Основная index.js, остальное старые обёртки
server/
  router.js          единственная таблица маршрутов /api/*
  auth.js            сессии (подписанная cookie), sendJson, readJsonBody, requireUser, requirePremium
  db.js              JSON-хранилище: loadDb/saveDb, listForUser/insertForUser/updateForUser/removeForUser
  gemini.js          AI-подбор, сравнение, чек-листы, эссе-коуч (схемы ответов, нормализация)
  agent.js           AI-советник: агент на Gemini function calling, инструменты над каталогом и кабинетом
  matcher.js         детерминированный скоринг по проверенным данным
  verifiedData.js    проверенный каталог университетов и стипендий с официальными ссылками
  workspace.js       все эндпоинты кабинета /api/workspace/*, дедлайны, уведомления, стоимость
  stripe.js          checkout, статус подписки, webhook
  *.test.*           тесты
src/
  App.jsx            лендинг, форма подбора, переключение языка, вход в кабинет
  data.js            тексты лендинга (copy.ru / copy.en) и витринный каталог
  fit.js             клиентская оценка соответствия, избранное в localStorage
  components/
    Reveal.jsx
    workspace/       экраны кабинета: *View.jsx, WorkspaceShell.jsx, AuthModal.jsx, api.js
public/assets/       картинки с хешем в имени, на них ссылается src/data.js
server.js            прод-сервер: статика из dist/ + routeApi
```

## Куда класть новое

- Новый API-маршрут: обработчик в подходящем модуле `server/` (кабинет → `workspace.js`), подключение в `server/router.js`. Новые файлы в `api/` не создавай: Vercel и так отправляет `/api/*` в `api/index.js`.
- Новый экран кабинета: `src/components/workspace/<Name>View.jsx` и пункт в `WorkspaceShell.jsx`.
- Новая коллекция данных: добавить ключ в `EMPTY_DB` в `server/db.js` и работать только через функции `*ForUser`.

## Стиль кода

- ESM `import`/`export`, расширения в относительных импортах обязательны (`./db.js`, `./api.js`). Встроенные модули через `node:` (`node:fs`, `node:crypto`).
- Двойные кавычки, точка с запятой, отступ 2 пробела, висячие запятые в многострочных литералах. Конфига Prettier/ESLint нет, поэтому просто повторяй манеру соседнего кода.
- Функции через `function`, стрелки только для коллбеков. В React только функциональные компоненты с `export default function Name(...)`, состояние на хуках, без внешних стейт-менеджеров.
- На сервере именованные экспорты. Обработчик имеет вид `async function handleX(req, res, env)`, а `env` передаётся явным аргументом. Внутри обработчиков `process.env` не читай.
- Ответы API только через `sendJson(res, status, payload)`. Ошибка всегда `{ error: "<code>", message: "<текст>" }`, тело запроса через `readJsonBody(req)`.
- Фронтенд ходит в API через `apiFetch` из `src/components/workspace/api.js` (cookie-сессия, разбор ошибок). Исключение: старый `postMatch` в `App.jsx`.
- Двуязычность обязательна. Любая строка, которую видит пользователь, есть на `ru` и `en`. В компонентах: `const isEn = lang === "en"` и `isEn ? "..." : "..."`. На сервере: `lang === "en" ? ... : ...`, язык из `body.lang`, `?lang=` или заголовка `x-unimatch-lang`, по умолчанию `ru`. Данные каталога хранятся как `{ en, ru }`.
- Классы Tailwind берут токены темы (`bg-brand`, `text-muted-foreground`, `bg-secondary`, `rounded-2xl`, `shadow-card`), а не произвольные hex-цвета. Новый цвет сначала добавляется переменной в `src/index.css`.
- Комментарии редкие и по делу. `console.log` в коде не оставлять, для ошибок сервера достаточно `console.error`.

## Зависимости

Новые npm-пакеты без явной просьбы не добавляй. Для HTTP есть `fetch`, для криптографии `node:crypto`, для дат встроенный `Date`, для иконок `lucide-react`. Если без пакета никак, сначала спроси.

## Что нельзя трогать

- `.env`, `.env.local`: секреты. Не читать, не выводить, не коммитить. Новая переменная окружения добавляется в `.env.example` с пустым значением.
- `.vercel/`: привязка к проекту Vercel.
- `.data/`: живая локальная база. Руками не править и не удалять. См. предупреждение про `saas.test.mjs`.
- `package-lock.json` руками не править.
- `public/assets/*`: не переименовывать, имена с хешем прописаны в `src/data.js`.
- `server/verifiedData.js`: проверенные факты (стоимость, минимальные GPA/IELTS, `officialSourceUrl`). Цифры и ссылки не выдумывать и не «округлять». Новая запись только с реальной официальной ссылкой `https://`, а оценочные суммы помечаются флагом `*IsEstimate: true`.
- Логику доступа не ослаблять: `requireUser`/`requirePremium`, лимит Free (1 подбор, 3 результата), фильтрацию по `userId` во всех `*ForUser`. Тест `saas.test.mjs` проверяет именно это и должен оставаться зелёным.
- Тексты-дисклеймеры о том, что UniMatch не гарантирует поступление, не удалять.
- `vercel.json` и схему маршрутизации без необходимости не менять.

## Перед тем как сказать «готово»

1. Оба тестовых файла проходят (с оглядкой на `.data`).
2. `npm run build` собирается без ошибок, если трогал `src/`.
3. Новые строки интерфейса есть на обоих языках.
4. В диффе нет изменений в запретных файлах и нет новых зависимостей.
