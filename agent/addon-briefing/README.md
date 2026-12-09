# Briefing add-on

A home card with a short, plain-English summary of your heating, websites and GitHub, written by
the [Winston agent](../README.md). Read-only.

## Install

1. In the agent folder run `npm install` (once) and make sure `ant auth status` shows you are signed in.
2. Copy this `addon-briefing` folder to `%APPDATA%\Winston\addons\briefing`
   (the Winston tray menu has **Open add-ons folder**).
3. In Winston, **Settings → Add-ons**: switch **Briefing** on and enter:
   - **Full path to the agent folder**: for example `C:\Users\you\Dev\Winston\agent`
   - **Hours between new briefings**: optional, default 6.

## How it behaves

- Winston runs it every 30 minutes, but a fresh briefing is kept on disk
  (`%APPDATA%\Winston\agent\briefing.json`), so most runs make **no AI call** and cost nothing.
- A new briefing is written when the last one is older than the setting, or when you press
  **Refresh now**. It uses Haiku 5.5 at low effort: well under a cent each time.
- The card's colour and headline ("2 things need attention") come from Winston's own status,
  not from the AI, so they stay right even if the AI is unavailable.
- If a refresh fails (Winston not running, sign-in expired, daily token limit reached), the last
  briefing stays on the card with a note saying why.
- It shares the agent's daily token limit (`WINSTON_AGENT_DAILY_CAP`).

## Try it without Winston

```powershell
cd agent
npm run briefing           # prints the JSON Winston would receive
```
