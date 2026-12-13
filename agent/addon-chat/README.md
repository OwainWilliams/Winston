# Agent chat add-on

Puts the [Winston agent](../README.md)'s web chat inside Winston as an add-on: a home card with a link
to the chat, which keeps the chat running for you. Nothing about the agent's safety rules changes.

Why a launcher: Winston runs add-ons as short programs that print a card, so a chat cannot live inside
one. This add-on **supervises** the agent's own web server (`src/web.ts`, the same thing `npm run web`
starts) and shows its state. Design notes: [AGENTDESIGN.md section 18](../../docs/AGENTDESIGN.md).

## Install

1. In the agent folder run `npm install` (once) and make sure `ant auth status` shows you are signed in.
2. From this folder run the installer:

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
   ```

   It copies the add-on to `%APPDATA%\Winston\addons\agent-chat` and remembers where the agent folder
   is (in `agent-dir.txt` beside the installed copy, never in the repository), so you do not have to
   type a path. Run it again after pulling a new version: it replaces the files and keeps your
   settings.
3. In Winston, **Settings → Add-ons**: switch **Agent chat** on. The settings are all optional:
   - **Full path to the agent folder**: leave empty to use the one the installer remembered. Fill it in
     only to point somewhere else (Winston's settings have no folder picker, so it is a text box).
   - **Let it propose heating changes?** Type `on` to allow. Anything else (including empty) is
     read-only. Even when on, the agent only *proposes*: you press Approve on the page.
   - **Start the chat automatically?** Empty or `on`: it is started whenever it is not running.
     Type `off` to start and stop it with the card's buttons.

## How it behaves

- Runs every minute. Each run takes a second or two when nothing needs doing.
- If the chat is not running and auto-start is on, it starts it. The card then says
  **Agent chat is running**, with the link, what it can do, and today's tokens and approved changes.
- Changing the heating-changes setting restarts the chat on the next run so the new setting applies.
- **Kill switch.** With heating changes allowed, the card has **Pause heating changes**. While paused,
  the card turns amber and says so, and the agent can neither propose nor approve any change (it
  checks on every call, so no restart is needed). **Resume heating changes** is only here, and in
  deleting `%APPDATA%\Winston\agent\writes-paused` by hand: the chat page can pause but never resume.
- **Recent heating changes.** The card lists the last five changes the agent attempted (made, not yet
  confirmed, or failed), so a change you did not expect shows up here. Each also shows a Windows
  notification when it happens.
- **Restart** always works on a server this add-on started. **Stop** appears only with auto-start off
  (otherwise it would just start again a minute later).
- It only stops a process **it started**: the process id is kept in `%APPDATA%\Winston\agent\chat.json`
  and its command line is checked before it is stopped. If something else already holds port 7375
  (for example you ran `npm run web` yourself) it leaves it alone and just shows the link.
- The chat's output goes to `%APPDATA%\Winston\agent\chat.log`.
- While it is on, a Node process runs all day. **Switching the add-on off does not stop a server that is
  already running.** To stop it for good, set auto-start to `off` and press **Stop** before switching the
  add-on off.

## Try it without Winston

```powershell
$env:WINSTON_SETTING_AGENT_DIR = "C:\path\to\Winston\agent"
powershell -NoProfile -ExecutionPolicy Bypass -File agent.ps1          # starts it, prints the card JSON
$env:WINSTON_ACTION = "stop"; $env:WINSTON_SETTING_AUTO_START = "off"
powershell -NoProfile -ExecutionPolicy Bypass -File agent.ps1          # stops it
```
