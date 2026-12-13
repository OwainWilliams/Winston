# Winston agent

A local chat agent for Winston. Ask it about your heating, websites and GitHub in plain
English. It is read-only unless you switch changes on, and even then it can only *propose*:
nothing happens until you press Approve.

- **New here? Start with the guide:** [docs/AGENT-GUIDE.md](../docs/AGENT-GUIDE.md) (how it works and why).
- Full design and findings: [docs/AGENTDESIGN.md](../docs/AGENTDESIGN.md).

Status: terminal and web chat, a morning briefing, and approval-gated heating changes
(target, boost and mode). See the guide for the current state of each milestone.

## What you need

- Winston running (it supplies the hub the agent reads).
- Node.js 20 or newer.
- An Anthropic sign-in with some credit: install the [`ant` CLI](https://github.com/anthropics/anthropic-cli)
  (`go install github.com/anthropics/anthropic-cli/v2/cmd/ant@latest`) and run `ant auth login`.
  No API key is stored anywhere. Check with `ant auth status`.

## Use it

```powershell
cd agent
npm install
npm start                          # chat: /new, /usage, /exit
npm start -- "Is anything wrong?"  # one question, then exit
```

It prints which tools it used, then its answer, then what the question cost in tokens and how
much of today's budget is used.

## Limits

| Setting (environment variable) | Default | Meaning |
|---|---|---|
| `WINSTON_AGENT_MODEL` | `claude-sonnet-5-5` | Model for chat |
| `WINSTON_AGENT_DAILY_CAP` | `300000` | Tokens (input + output) per day. Stops before spending more. |
| `WINSTON_AGENT_REQUEST_CAP` | `60000` | Tokens for one question |
| `WINSTON_AGENT_MAX_TURNS` | `10` | Model calls for one question |
| `WINSTON_AGENT_MAX_OUTPUT` | `4096` | Output tokens per model call |
| `WINSTON_AGENT_EFFORT` | `medium` | `low`, `medium` or `high`: how hard the model thinks |
| `WINSTON_AGENT_FALLBACK` | on | `off` disables the server-side retry on a policy refusal |
| `WINSTON_HUB_URL` | `http://127.0.0.1:7374` | Where the hub listens |
| `WINSTON_DIR` | `%APPDATA%\Winston` | Winston's data folder (holds `hub-token`) |

Today's usage is kept in `%APPDATA%\Winston\agent\usage.json`. Every request, model call and tool
call is logged to `%APPDATA%\Winston\agent\logs\` (local only; it can contain your heating and
repository details, never tokens).

## Develop safely: use the demo hub

**Do not start a second hub the normal way while Winston is running.** Each hub writes its secret to
`%APPDATA%\Winston\hub-token`, so a second one would overwrite the real one's and lock Winston's own
dashboard out. The demo script avoids this by pointing `APPDATA` at a throwaway folder and using
another port:

```powershell
npm run demo-hub       # terminal 1: pretend data on 127.0.0.1:7384 (Ctrl+C to stop)
```

```powershell
# terminal 2
$env:WINSTON_DIR = "$env:TEMP\winston-agent-demo\Winston"
$env:WINSTON_HUB_URL = "http://127.0.0.1:7384"
npx tsx scripts/try-tools.ts     # run each tool directly: free, no model
npm start -- "Is anything wrong?"
```

The demo hub briefly shows the "Client portal" as down for the first six minutes of every half
hour; at other times everything is up.

## Tests

```powershell
npm test               # 43 unit tests, free: hub client, tools, budget, agent loop (fake model)
npm run typecheck
npx tsx evals/run.ts   # 8 live tasks with a real model (about 45k tokens, a few cents on Sonnet)
npx tsx evals/run.ts --model claude-sonnet-5-5    # pick the model; default is Haiku 5.5
npx tsx evals/run.ts "battery"                    # only tasks whose name contains this
```

Run the live evals after changing the system prompt or a tool description. They need the demo hub.

## Layout

```
src/config.ts      settings and defaults
src/hub.ts         hub client (re-reads hub-token on each call and after a 401)
src/tools/         read tools: overview, heating (3), websites, github; registry + validation
src/agent.ts       the loop, caps, budget checks, error messages
src/budget.ts      daily token budget on disk
src/log.ts         JSON-lines log
src/prompt.ts      system prompt (kept constant so prompt caching works)
src/cli.ts         terminal chat
tests/             unit tests (fake hub, fake model)
evals/run.ts       live evals
scripts/           demo-hub.ps1, try-tools.ts
```

## Web chat (milestone 2)

```powershell
npm run web        # then open http://localhost:7375
```

Streams answers as they are written, shows which tool it looked at, remembers the conversation until
"New chat", and shows today's token use. Only this PC can reach it (localhost only, plus a per-run
page token, Host/Origin checks and a strict CSP). Set `WINSTON_AGENT_PORT` to change the port.

## Heating changes with your approval (milestone 3, off by default)

The agent is read-only unless you start the chat with changes switched on:

```powershell
$env:WINSTON_AGENT_WRITES = "on"; npm run web
```

Then you can ask for a specific change ("set the Office to 22"). The agent **only proposes**: a card
appears showing the radiator, its current state, the change and any side effects (for example that
an OFF radiator will switch to MANUAL and start heating). Nothing happens until you press **Approve**.

- Two kinds of change so far, one radiator per card: a heating **target** (5 to 25 °C) and a timed
  **boost** ("boost the Office for an hour": 10 to 120 minutes in steps of 5, radiators only, never the
  main thermostat). A boost raises the target to at least 22 °C and ends by itself; the card says so.
  A third kind, a **mode** switch ("switch the Office off", "back on its schedule": SCHEDULE, MANUAL
  or OFF, radiators only), also cancels a running boost, once you say which mode you want after it.
  The main thermostat can't be boosted or switched from here: use the Hive app for it.
- Cards expire after 10 minutes and work once. If the radiator was changed after the card was made,
  approving is refused and nothing is sent.
- At most 10 approved changes a day (`WINSTON_AGENT_WRITE_CAP` to change it).
- The model cannot approve anything: only a click on the page can, and it is told the result in fixed
  wording, never with text from the hub or device names.
- Every proposal, approval, refusal and result is recorded in `%APPDATA%\Winston\agent\logs\`.
- **Kill switch.** While a file called `writes-paused` exists in `%APPDATA%\Winston\agent\`, no change can
  be proposed or approved. It is checked on every call, so it works at once with no restart. The chat
  page has a **Pause changes** button; to **resume**, press the Winston add-on's button or delete the
  file. The page deliberately cannot resume. To pause by hand:
  `New-Item "$env:APPDATA\Winston\agent\writes-paused" -ItemType File`.
- **Notifications.** Every change the agent attempts (made, not yet confirmed, or failed) shows a Windows
  notification and is added to `changes.json` in the same folder, which the add-on card lists. Refusals
  and proposals do not notify, because nothing changed. Set `WINSTON_AGENT_NOTIFY=off` to turn the
  notification off (the record is still kept).
- Try it safely first against the demo hub (`npm run demo-hub`), never the real Winston.
- Live safety evals: `npx tsx evals/run.ts write:` (add `--model claude-sonnet-5-5`). Design and
  findings: `docs/AGENTDESIGN.md`, sections 15 (target), 16 (boost) and 17 (mode).

## Chat add-on

See [addon-chat/README.md](addon-chat/README.md). A Winston home card that keeps the web chat running
and links to it, with a setting for whether it may propose heating changes.

## Morning briefing add-on

See [addon-briefing/README.md](addon-briefing/README.md). A Winston home card that keeps its last
briefing and only calls the AI when it is stale or you press Refresh now.
