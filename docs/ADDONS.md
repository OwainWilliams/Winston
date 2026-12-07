# Writing a Winston add-on

An add-on gives Winston a new card on the home screen and a page of its own.
It is a folder containing a small settings file and a program in any language.
Winston runs the program on a schedule; the program prints JSON; Winston draws it.

## Where add-ons live

`%APPDATA%\Winston\addons\<folder>\`

The tray icon has an **Open add-ons folder** shortcut. The folder name is the
add-on's id: lowercase letters, numbers and hyphens only. New add-ons appear
on the Settings page within a few seconds, switched **off** until you turn
them on.

> Add-ons run with the same access to the PC as the person using it. Only
> install ones you wrote or trust.

## 1. addon.json

```json
{
  "name": "Hello",
  "run": ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "hello.ps1"],
  "every_minutes": 5,
  "settings": [
    { "key": "NAME", "label": "Your name" },
    { "key": "API_KEY", "label": "API key", "secret": true }
  ]
}
```

| Field | Meaning |
|---|---|
| `name` | Shown in the menu and on the home card. Required. |
| `run` | The program and its arguments, as a list. Required. It runs inside the add-on's folder. A program in that folder is used before one on the PATH. |
| `every_minutes` | How often to run. Minimum and default: 1. |
| `settings` | Optional fields shown on the Settings page. Keys are capitals, numbers and underscores. `secret` ones are masked. All values are stored encrypted. |

## 2. What your program receives

Environment variables:

- `WINSTON_SETTING_<KEY>` for each setting, for example `WINSTON_SETTING_API_KEY`
- `WINSTON_ACTION`: empty on a normal run, or the id of the button, slider or form someone used
- `WINSTON_INPUT_<KEY>`: what they entered. A slider sends `WINSTON_INPUT_VALUE` (1 to 100); a colour choice sends the preset's `value` or the picked `#rrggbb`; a form sends one per field, with ticked boxes joined by commas

It has 60 seconds to finish.

## 3. What your program prints

One JSON object on standard output. Only `headline` is required.

```json
{
  "headline": "38% free",
  "detail": "Lowest of 2 drives",
  "level": "ok",
  "actions": [{ "id": "clean", "label": "Empty recycle bin" }],
  "blocks": [
    { "type": "stats", "title": "Totals", "items": [{ "label": "Drives", "value": "2" }] },
    { "type": "list", "title": "Drives", "rows": [
      { "title": "Drive C:", "detail": "180 GB free of 476 GB", "status": "38% free", "level": "ok", "url": "https://example.com",
        "actions": [{ "id": "clean-c", "label": "Clean up", "confirm": "Delete temporary files on C:?" }],
        "slider": { "id": "quota-c", "label": "Quota", "value": 80 },
        "colors": { "id": "tag-c", "value": "#2f6bff", "presets": [{ "label": "Red", "value": "red", "color": "#ff3b30" }] } }
    ] },
    { "type": "chart", "title": "Free space", "unit": "%", "points": [{ "label": "C:", "value": 38 }] },
    { "type": "form", "title": "Add a drive", "action": "add", "submit": "Add", "fields": [
      { "key": "NAME", "label": "Name", "type": "text" },
      { "key": "DRIVES", "label": "Drives", "type": "checks", "options": [{ "value": "D", "label": "Drive D:" }] }
    ] },
    { "type": "text", "text": "Any plain text." }
  ]
}
```

| Field | Meaning |
|---|---|
| `headline`, `detail` | The home card and the top of the page. |
| `level` | `ok`, `warn` or `bad`. Sets the status chip and counts towards the alerts on the home screen. |
| `actions` | Buttons on the page. Clicking one runs your program again with `WINSTON_ACTION` set to its `id`. Add `confirm` text to ask before running. |
| `blocks` | The page, top to bottom. Types: `stats` (labelled values), `list` (rows with an optional status chip, link, `actions` buttons, a `slider` and `colors`: preset dots, plus a colour picker when `value` is given), `form` (text boxes and tick boxes with a submit button), `chart` (bars) and `text`. Each can have a `title`. |

If the program fails, prints something that is not JSON, or takes too long,
Winston shows the problem on the card and keeps the last good result.

## Examples

Three ready-made add-ons are installed with Winston and live in
[`addons/`](../addons) in this repository:

- **hello**: the smallest useful add-on, with one setting and one button
- **weather**: the weather now, the next 12 hours and the coming days for your town, from Open-Meteo (free, no account needed)
- **system**: processor, memory, drives and uptime for this PC, with stats, lists and charts

- **hue**: Philips Hue lights, with pairing, buttons and a brightness slider on each row, a form and a saved key

Installing a new version of Winston replaces these three with the latest
copies. To change one, copy its folder under a new name and edit the copy.

## Trying one while developing

Run your program by hand and check it prints the JSON you expect, then drop
the folder in and switch it on. Use **Refresh** on the add-on's page to run it
again straight away.
