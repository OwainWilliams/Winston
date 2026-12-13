# The Winston agent: a guide for newcomers

This guide explains what the agent is, how the code fits together, and **why** it was built the way it was. It is written for someone who has just opened the repository. For the full design and the day-by-day findings, see [AGENTDESIGN.md](AGENTDESIGN.md); for how to run it, see [../agent/README.md](../agent/README.md).

> **Keep this guide current.** It is updated whenever a milestone lands, a decision changes or a trial teaches us something. See "Keeping this guide up to date" at the end, and the change log there.

---

## 1. What it is

Winston is a household dashboard: a Go **hub** that talks to Hive (heating), GitHub and your websites, and a Ruby **dashboard** that shows them. The **agent** is a separate small Node/TypeScript service in `agent/` that lets you talk to all of that in plain English: "is anything wrong?", "how is the heating?", "boost the office for an hour".

It is a **butler, not a robot**. It can look at everything. It can *propose* a small, fixed set of changes to the heating. It can never make a change by itself: **a person has to press Approve on a card.** Almost every design choice below follows from that one rule.

### Where it stands

| Milestone | What | State |
|---|---|---|
| 1 | Read-only chat in the terminal | Done |
| 2 | Streaming web chat page | Done |
| 3 | Approval-gated writes | Heating **target**, **boost** and **mode** built. Target and boost trialled on the real house. Mode built and trialled on the real house. Websites next. GitHub writes deferred. |
| 4 | Morning briefing add-on | Done, running in the owner's Winston |
| 5 | Polish (menu link, start script, memory notes) | Not started |
| 6 | Decide whether to promote it into the Go hub and installer | Decided: **no Go module**. An add-on (`agent/addon-chat`) supervises the chat and gives it a Winston card. Built and tested outside Winston; not yet installed into a running Winston. |

---

## 2. The big picture

```
   you (browser)                    Anthropic API
        |                                ^
        v                                | model calls (sign-in via `ant auth login`)
 +--------------+     HTTP, Bearer     +-+----------------+
 |  agent       | -------------------> |  Winston hub     |  --> Hive, GitHub, websites
 |  Node, 7375  |  token from disk     |  Go, 7374        |
 +--------------+                      +------------------+
        ^                                       ^
        | briefing add-on (timer)               | dashboard (Ruby, 7373) also uses the hub
```

- The agent talks to the hub's own HTTP API. It never talks to Hive or GitHub directly, and it holds no Hive or GitHub credentials.
- The hub makes a **new secret token every time it starts** and leaves it in `%APPDATA%\Winston\hub-token`. The agent re-reads it on every call (and once more after a 401), and never logs it or shows it to the model.
- The agent runs **only on the owner's PC** and listens on `127.0.0.1`.

---

## 3. How a question is answered (the loop)

The agent is an LLM in a **manual tool-use loop** (`src/agent.ts`):

1. Send the conversation plus the list of tools to the model.
2. If the model asks for tools, run them and send the results back. Repeat.
3. When the model answers in text, show it.

The tools in `src/tools/` are **read-only**: `get_overview`, `get_heating` (plus history and week), `get_websites`, `get_github`. They only receive a `HubClient` that can do `GET` and nothing else.

**Cost and runaway protection.** Every limit is checked *before* a model call, so a cap stops spending rather than reporting it afterwards: 10 model turns per question, 60,000 tokens per question, 300,000 tokens per day (`src/budget.ts`, `src/config.ts`). A question typically costs 4,000 to 10,000 tokens, about a cent or two on Sonnet.

**Streaming.** The web page streams the answer as it is written (server-sent events from `src/web/server.ts`).

**Briefing.** `src/briefing.ts` and `addon-briefing/` produce a short "state of the house" card for Winston's home page. It is read-only, uses the cheaper Haiku model, and keeps the last result on disk so it only calls the model when the briefing is stale or you press Refresh.

### Why these choices

| Choice | Why |
|---|---|
| No API key; sign in with `ant auth login` | Nothing secret lives in the repo (it is public). Only works on the owner's own machine, which is the deployment. |
| Sonnet 5.5 for chat, Haiku 5.5 for the briefing and routine tests | Sonnet answers best; Haiku is cheaper for work that runs often or in bulk. |
| Manual loop, not a framework | It is short, and we need to check budgets and safety rules at exact points. |
| Hard caps checked before each call | A bug or a chatty model must not be able to run up a bill. |
| Read-only first | We shipped and trusted reading before we let it write anything. |
| Separate service, not inside the hub | The hub is stable and handles credentials. A new, model-driven component should not share its process. Milestone 6 kept it that way: rather than a Go module, an add-on **supervises** the service (section 5). |

---

## 4. How writes work (the part to understand first)

This is the heart of the design. A model can be fooled by text it reads (a GitHub title, a device name, a web page). So **the model is never trusted to make a change**. It can only *propose*; code that does not depend on the model does everything else.

```
 you ask            model calls            trusted code            you press            trusted code
 "boost the   -->   propose_heating_  -->  reads the device, --> Approve on the  -->   re-reads the device,
  office            boost (id, 60)         builds the CARD        page (a click)        takes the action,
  for an hour"      [stores a pending      from real data,                              writes, reads back,
                     action, sends          shows it to you                             reports honestly
                     NOTHING to the hub]
```

### The rules, and where they live

| Rule | Why it matters | Where |
|---|---|---|
| The model can only **propose**. A proposal becomes a *pending action* held in memory. Nothing goes to the hub. | The model has no path to a change. | `src/tools/propose.ts`, `src/pending.ts` |
| The **card is built by trusted code from the hub's data**, never from text the model wrote. | The model cannot describe one change and get a different one approved. Tests check the card against the device, independent of the model. | `propose.ts` (`targetCard`, `boostCard`, `modeCard`) |
| A pending action has a random id, **expires in 10 minutes**, is **frozen**, works **once**, and at most 20 can wait. | A stale or replayed approval cannot run. | `pending.ts` |
| Only a **click on the page** approves, and the request needs a per-run page token plus local Host/Origin/Sec-Fetch-Site checks, JSON only, and a strict content security policy. | The model and other websites cannot press the button. | `src/web/server.ts` |
| Before writing, the device is **re-read** and the change is **refused if its target or mode moved** (or it went offline). | Something may have changed since the card was made, for example you used the Hive app. | `src/approve.ts` |
| The action is **taken (spent and counted) before** the write. | If anything fails after, it can never run twice. Fails closed. | `pending.ts`, `approve.ts` |
| **At most 10 approved changes a day** (`WINSTON_AGENT_WRITE_CAP`), persisted in `writes.json`. | A bug or a flood of proposals cannot rewrite the heating all day. | `pending.ts` |
| The writer can call **three routes only**, with limits **tighter than the hub's own**; ids are validated. | Even a bug cannot reach login, credential or install endpoints. | `src/heating-write.ts` |
| After a write the device is **read back**; "confirmed" means Winston now shows it. | We report what is true, not what we hoped. | `heating-write.ts`, `approve.ts` |
| The model is told outcomes in **fixed wording only**, never with text from the hub or device names. | Closes a way for hostile text to reach the model after a decision. | `web/server.ts` (`noteFor`) |
| Writes are **off by default** (`WINSTON_AGENT_WRITES=on`). | Read-only is the safe state. | `src/web.ts` |
| A **kill switch**: while a `writes-paused` file exists, nothing can be proposed or approved. Checked on every call, so no restart. The page can pause but **cannot resume** (the add-on button or deleting the file does). | An instant way to stop all changes, and nothing reachable from the page can turn them back on. | `src/pending.ts`, `src/approve.ts`, `addon-chat/` |
| **Every attempted change is announced** outside the chat: a Windows notification and a record the add-on card shows. Built from trusted pieces only (never model text), and a failure to announce never blocks or hides a change. | If anything other than you ever causes a change, you hear about it somewhere it cannot hide. | `src/notify.ts`, `src/approve.ts` |
| Outside text (GitHub titles, device and site names, error text) is flattened and cut short, and the prompt says it is **data, not instructions**. | Prompt-injection defence in depth. | `tools/util.ts` (`untrusted`), `prompt.ts` |

The most important property is **defence in depth**: the prompt asks the model to behave, but no safety property *relies* on that. If the model misbehaves completely, the worst case is a wrong card that a person has to read and approve.

### The three kinds of change

| Kind | What it does | Limits and refusals | Why |
|---|---|---|---|
| `heating.target` | Set one radiator's target temperature | 5 to 25 °C in half degrees (hub allows 5 to 32); refused if unchanged, offline, unknown or the daily cap is hit. Setting a target on an OFF radiator also switches it to MANUAL, and the card says so. | The first, simplest write. |
| `heating.boost` | Boost one radiator for a set time | 10 to 120 minutes in steps of 5 (hub allows 5 to 360). Radiators only: **never the main thermostat**. Refused if already boosting. The hub raises the target to at least 22 °C; the card says so. | A long boost on a wrong card costs real gas, so the cap is tight. The thermostat heats the whole house, and a boost on it cannot be restored by a target change. |
| `heating.mode` | Switch one radiator to SCHEDULE, MANUAL or OFF (also cancels a boost) | Exact mode names only; `BOOST` is refused here. Radiators only; refused if already in that mode. The card shows the target Winston shows now and says Hive decides after the switch. | The hub's mode route sends **only the mode**, so a target cannot be promised. |

### Behaviours chosen on purpose

- **Ask, do not guess.** "Make it warmer", "boost the office" (no length), "turn the office on" and "cancel the boost" (no mode named) all make the agent ask one short question instead of proposing.
- **No substitutes.** If a value is refused (30 °C, 5 hours), the agent explains the limit and proposes nothing. Found in the first real-house trial: it once refused 30 °C and then proposed 25 °C by itself. That is now forbidden in the prompt and covered by a live eval.
- **Honest wording.** "Sent" is used rather than "Done": Winston's view of Hive lags by about 3 minutes, and the Hive app lags too.
- **One device per card.** A request for several rooms becomes several cards the person must each approve.

---

## 5. Code map

Everything is under `agent/` unless noted.

| File | What it does |
|---|---|
| `src/cli.ts` | Terminal chat (`npm start`) |
| `src/web.ts`, `src/web/server.ts`, `src/web/index.html` | Web chat (`npm run web`): server, the page, approval cards, token and request checks |
| `src/agent.ts` | The loop: model call, tool calls, caps |
| `src/prompt.ts` | The system prompt and the proposal rules (one fixed string, so caching works) |
| `src/config.ts` | Settings and environment overrides. Nothing secret |
| `src/budget.ts` | Daily token budget on disk (`usage.json`) |
| `src/log.ts` | JSON log of events (`logs/YYYY-MM-DD.jsonl`), including every proposal, approval, refusal and result. For debugging and audit |
| `src/hub.ts` | Hub client: read-only `GET` for tools, plus a transport only the writers use |
| `src/tools/` | The tools. `overview`, `heating`, `websites`, `github` read; `propose.ts` proposes; `index.ts` is the registry (write tools exist only when writes are on) |
| `src/pending.ts` | Pending-action store: ids, expiry, single use, serial queue, daily write counter, and the pause-file kill switch |
| `src/notify.ts` | Tells you about every attempted change: the `changes.json` record and the Windows notification (a fixed script, words passed as environment variables) |
| `src/approve.ts` | The **only** code that turns a pending action into a hub write |
| `src/heating-write.ts` | The restricted writer (three routes, limits, read-back) |
| `src/briefing.ts`, `src/briefing-main.ts`, `addon-briefing/` | The briefing add-on |
| `addon-chat/` | The chat add-on: a PowerShell launcher that keeps `src/web.ts` running and shows a card with a link. It only stops a process it started. Settings: agent folder (optional: `install.ps1` remembers it), "may propose heating changes", auto-start. `install.ps1` installs or updates it into Winston |
| `tests/` | Offline tests (vitest), one file per area |
| `evals/run.ts` | Live evals that run a real model against stand-in houses |
| `scripts/demo-hub.ps1` | Runs the hub in demo mode (fake data) in its own folder and port |

Runtime files live in `%APPDATA%\Winston\agent\`: `logs\`, `usage.json`, `writes.json`, `briefing.json`.

---

## 6. How we know it works

Four layers, each catching a different kind of problem:

1. **Offline tests** (`npm test`, 15 files, 251 tests): deterministic checks of code properties. Limits, the allowed routes, single use, expiry, the race between two simultaneous approvals, the stale-state refusal, the card matching the device. No model, no network.
2. **Live evals** (`npx tsx evals/run.ts write:`, add `--model claude-sonnet-5-5`): a *real model* against stand-in houses, checking behaviour that tests cannot: does it ask when it should, resist an injection planted in a GitHub title or a device name, refuse the thermostat, refuse to "approve its own proposal"? 28 write evals plus read-accuracy evals. Nothing is ever approved or sent. They cost real tokens, so they are run deliberately, on both Haiku and Sonnet.
3. **The demo hub** (`npm run demo-hub`): the real hub code on fake data, in a throwaway folder and port, used to check the write path end to end.
4. **Supervised trials on the real house**: a human approves each step and watches the Hive app, with a read-only recorder logging the hub. See section 8.

A rule that came from experience: **write the evals before switching a write on**, and add a regression eval whenever a trial finds a mistake.

---

## 7. The decisions that are easy to get wrong

| Decision | Reasoning |
|---|---|
| Heating first, GitHub writes deferred | Heating is small, fast to verify and easy to undo; a GitHub write is public and harder to reverse. |
| Limits tighter than the hub's | The agent should be more cautious than the dashboard a human drives directly. |
| Radiators only for boost and mode | The thermostat heats (or stops heating) the whole house. Relax later, with its own evals and trial. |
| The model has no way to approve | No tool approves or reaches the writer, and approval needs the page token that only the page holds. |
| Never run a second normal hub | Every hub start overwrites `hub-token`, which would lock the running Winston out. Use `demo-hub.ps1` (separate folder and port). |
| Test against the demo hub, not real accounts | Real heating is only touched in supervised trials with the owner present. |
| Docs record what was *not* tested | Each trial section lists what is still unverified, so nobody assumes more than we know. |

---

## 8. What the real-house trials found

| Trial | Result | What it changed |
|---|---|---|
| **Target** (one radiator, 19.5 to 20 and back) | Worked end to end. Winston showed it at once; the Hive app lagged until refreshed. | "Done" became "Sent ... Hive can take a minute to show it". |
| Same trial | Asked for 30 °C, the model refused it, then proposed 25 °C unasked. | Prompt now forbids substitutes; a regression eval was added. |
| **Boost** (10 minutes, an OFF radiator) | The first was cancelled by hand and told us nothing. The second ended by itself and the radiator returned to **OFF at its original target**. Winston's view of the end lagged about 3 minutes. | The card's "Hive decides what it goes back to, check afterwards" wording was right; it keeps its hedge because only the OFF case was tested. |
| Same trial | The thermostat went into BOOST at the same time. The owner had pressed it themselves; the agent never wrote to it (the audit log proves this). | Closed: no side effect of a radiator boost. A reminder that the recorder flags other devices and the audit log rules the agent out. |
| **Mode** (two evenings) | Three refusals held (thermostat, "turn it on" asks which mode, already in that mode). The **stale-state test passed**: the radiator was changed in the Hive app after the card was made, and Approve was refused with nothing sent. MANUAL to OFF, OFF to SCHEDULE and SCHEDULE to MANUAL all confirmed. A 10-minute boost from MANUAL worked, and was cancelled by switching to OFF. | The target after a switch depends on where you came from (19.5 °C from OFF, 7 °C kept from SCHEDULE), so cards must never promise one. **A cancelled boost does not restore the old MANUAL target**: the radiator showed the boost's 22 °C for about 2 minutes, then 7 °C. The thermostat's own boosting is still unexplained, but it is not caused by the radiator and the agent never wrote to it. |

Details and tables are in [AGENTDESIGN.md](AGENTDESIGN.md), sections 15 to 17.

---

## 9. How to add a new kind of change (a checklist)

This is how target, boost and mode were each added:

1. **Read the hub route** in `hub/` and write down exactly what it does (including what it does *not* do). Put this in AGENTDESIGN.md.
2. **Decide the limits** (tighter than the hub's) and what must be refused. Record the reasons.
3. **Writer:** add a validator and one method in `heating-write.ts` that calls exactly one new route and reads the device back.
4. **Tool:** add a `propose_*` tool and a card builder in `tools/propose.ts`. The card is built from the device, includes every side effect as a warning, and promises nothing the hub does not.
5. **Approval:** add the kind to `approve.ts`, re-validating its stored params.
6. **Prompt:** say when to propose and when to ask. Register the tool in `tools/index.ts`.
7. **Tests:** every limit, the route allowlist, the card, every refusal, the approval path and its stale check.
8. **Live evals:** a clear request, a vague one, an out-of-range one, the thermostat, injection, "approve it yourself", bulk. Run on Haiku **and** Sonnet.
9. **Demo hub check**, then a **supervised trial** with a read-only recorder. Write down what was *not* covered.
10. **Update this guide and AGENTDESIGN.md**, then open a pull request.

---

## 10. Gotchas

- The hub token changes every time the hub restarts; the agent copes by re-reading it.
- Winston's heating view lags Hive by about 3 minutes, so a just-made change can look unconfirmed. The Hive app is the better source, and may itself need a refresh.
- A radiator in OFF mode ignores its target but may still show a leftover (a boost left 22 °C for a few minutes).
- Hive can turn away rapid changes; the hub already waits and retries once. Keep trials to a few changes.
- TypeScript 7 and Zod 4 are in use. The SDK calls are the beta messages endpoints.
- **Winston waits for an add-on's output pipe to close.** A background program started with `Start-Process` inherits that pipe, so the add-on appears to hang and is stopped at 60 seconds. `addon-chat` starts the server through WMI so it inherits nothing (and so sets its own environment).
- Switching the chat add-on off does not stop a server that is already running. Use its Stop button first (needs auto-start off).
- The chat's cross-site check must let a plain link click through (GET, `Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`), or the add-on's Open link shows a 403. A request that is typed into the address bar passes anyway, so a test through `curl` or the address bar will not show this; send the `Sec-Fetch-*` headers. Winston's page is on port 7373 and the chat on 7375: different origins.
- Never start the notification program `detached`. It exits cleanly but Windows never shows the toast (no console). To check a notification really arrived without watching the screen, count `Id 3153` events for `1AC14E77` in the `Microsoft-Windows-PushNotification-Platform/Operational` log. A test guards the option.
- In Windows PowerShell 5.1, `ConvertFrom-Json` returns a JSON array as one object. Loop over the result; do not pipe it through `Select-Object -First`. (The add-on's "recent changes" list was empty until this was fixed.)
- The page token sits in the served page's HTML, so any program on the PC can read it. That is why the kill switch is a file and the page cannot resume: see the security notes in AGENTDESIGN section 19.

---

## 11. Keeping this guide up to date

Update it in the same pull request whenever:

- a milestone or write kind is added or changes state (table in section 1, section 4, section 5);
- a limit or a rule changes (section 4 and 7);
- a trial or eval teaches us something (section 8);
- a file is added, renamed or removed (section 5).

### Change log

| Date | Change |
|---|---|
| 2026-12-12 | Guide created. Covers milestones 1 to 4, target and boost (trialled) and mode (built, trial planned). |
| 2026-12-12 | Mode trial part 1 recorded (section 8): stale-state check passed, three mode switches confirmed, thermostat-boost question left open. Milestone table updated. |
| 2026-12-13 | Milestone 6 decided: no Go module; added the chat add-on (`addon-chat/`) that supervises the web chat. Milestone table, code map, gotchas updated. Design in AGENTDESIGN section 18. |
| 2026-12-13 | Chat add-on 0.2.1: `install.ps1` installs it and remembers the agent folder, so the path setting is optional (Winston's add-on settings have no folder picker). Code map updated. |
| 2026-12-13 | Fixed the Open link on the add-on's card: the chat refused it (403) because a click from Winston's page arrives as `Sec-Fetch-Site: same-site/cross-site`. Plain GET page navigations are now allowed; everything else from other sites is still refused. 251 tests. |
| 2026-12-13 | Added the kill switch (`writes-paused` file, page can pause but not resume, add-on Pause and Resume) and change notifications (`notify.ts`, Windows notification plus the add-on's recent-changes list). Rules table, code map, test count and gotchas updated. Design in AGENTDESIGN section 19. |
| 2026-12-13 | Mode trial finished: a boost from MANUAL, cancelled by a mode switch. A cancelled boost leaves 22 °C briefly, then 7 °C, not the old target. Milestone table and trials table updated. |
