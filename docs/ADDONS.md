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
| `every_seconds` | Optional. Run this often instead, at least 5. The add-on's page then refreshes this often too. Use it only where fresh data matters, as it runs your program all day. |
| `settings` | Optional fields shown on the Settings page. Keys are capitals, numbers and underscores. `secret` ones are masked. All values are stored encrypted. Add `"link"` (an `https://` address) and `"link_text"` to show a clickable link under the label, for example to where an API token is created. |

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
| `blocks` | The page, top to bottom. Types: `stats` (labelled values), `list` (rows with an optional status chip, link, `actions` buttons, a `slider` and `colors`: preset dots, plus a colour picker when `value` is given), `form` (text boxes and tick boxes with a submit button; a text box takes 100 characters unless its field sets `"maxlength"`, up to 2000), `chart` (bars), `record` (a turntable, see below) and `text`. Each can have a `title`. |

A `list` block with `"collapsible": true` and a `title` folds up under its title, with a row count. Winston remembers which ones you left open or closed.

A `record` block draws a spinning record with a tonearm, a progress bar and buttons:

```json
{ "type": "record", "state": "Now playing on Kitchen", "title": "Song", "artist": "Band", "album": "Album",
  "art": "https://example.com/cover.jpg", "active": true, "playing": true, "progress_ms": 61000, "duration_ms": 243000,
  "actions": [{ "id": "previous", "label": "Previous track", "glyph": "previous" },
              { "id": "pause", "label": "Pause", "glyph": "pause" },
              { "id": "next", "label": "Next track", "glyph": "next" }] }
```

The record spins and the progress bar moves while `playing` is true. `glyph` is `previous`, `play`, `pause` or `next`; a button with no glyph shows its label. Buttons work like any other action. The elapsed time counts up on the page between runs, so a slow schedule does not freeze it; a change in what is playing shows at the add-on's own run pace.

If the program fails, prints something that is not JSON, or takes too long,
Winston shows the problem on the card and keeps the last good result.

## Examples

Winston's own add-ons live in [`addons/`](../addons) in this repository and are
installed from **Settings → Add-ons**:

- **hello**: the smallest useful add-on, with one setting and one button
- **weather**: the weather now, the next 12 hours and the coming days for your town, from Open-Meteo (free, no account needed)
- **system**: processor, memory, drives and uptime for this PC, with stats, lists and charts
- **hue**: Philips Hue lights, with pairing, buttons and a brightness slider on each row, a form and a saved key
- **spotify**: what is playing, as a spinning record with previous, play/pause and next. Shows the `record` block, signing in through a link and a form, and keeping its sign-in encrypted

To change one, copy its folder under a new name and edit the copy; **Update**
replaces the original's files.

## Adding an add-on to the market

The market is the `addons/` folder. To add or update an add-on there:

1. Put its folder in `addons/`, with a `"version"` in its `addon.json`.
2. List it in [`addons/index.json`](../addons/index.json) with the same name and
   version, a description, and every file in the folder.
3. To publish a change later, raise the version in both places.

The build fails if `index.json` and the folders disagree. Winston reads the list
from the `main` branch, so an add-on is available as soon as it is merged.
