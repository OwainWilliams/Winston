# Winston

A personal dashboard for Windows, in the spirit of a household butler: one
place to check on things and act on them. It runs entirely on your own PC.

![Winston home screen showing alerts across heating, websites and GitHub](docs/home.png)

| Module | What it does |
|---|---|
| **Heating** | Hive thermostat and radiator valves: temperatures, targets, modes, boost, schedule and history |
| **Websites** | Checks your sites every minute: up or down, response time, 24-hour history |
| **GitHub** | Open pull requests and issues across your account and every organisation you belong to, with review and check status |
| **Spotify** | A record player showing what is playing, with play, pause and skip |

| Heating | Websites |
|---|---|
| ![Heating page with thermostat gauge and radiators](docs/heating.png) | ![Websites page with 24-hour uptime strips](docs/websites.png) |

Screenshots show demo data.

## Install

Download **Winston-Setup.exe** from the
[latest release](https://github.com/OwainWilliams/Winston/releases/latest)
and run it. Nothing else needs installing: Ruby is bundled.

- Winston opens in its own window and sits in the system tray.
- The installer is not code-signed. This is a hobby project, and signing costs
  money. So Windows shows a "Windows protected your PC" prompt the first time:
  choose **More info**, then **Run anyway**. Microsoft Defender may also block
  the download; that is a caution about a new unsigned app, not a detected
  virus. You can allow it under **Windows Security → Protection history**, or
  build it yourself from this source.
- Tick **Start Winston when I sign in** during setup to have it always running.
- Winston checks for a newer release once a day. **Settings → Updates** (or
  **Check for updates** in the tray menu) installs it in one click.

## Add-ons

Anyone can extend Winston with an add-on: a folder with a small settings file
and a program in any language that prints JSON. Each add-on gets a home card
and its own page. See **[docs/ADDONS.md](docs/ADDONS.md)**.

## How it fits together

- **hub/** (Go) runs each module's checks, keeps history in a local SQLite
  file and serves a local API on port 7374. In the installed app it is also
  the launcher and tray icon.
- **dashboard/** (Ruby, Sinatra) draws the pages at <http://localhost:7373>.
- **addons/** is the add-on market: Hello, System, Hue lights and Weather. They are installed from **Settings → Add-ons**, not bundled.
- **installer/** and **.github/workflows/** build the Windows installer.

## Run from source

You need [Go](https://go.dev/dl/) 1.24 or newer and
[Ruby](https://rubyinstaller.org/) 3.1 or newer.

Double-click `start.bat`. The first run builds the hub and installs the gems,
then opens the dashboard. `start.bat demo` runs with pretend data.

To publish a new installer, publish a GitHub release with a version tag such as `1.0.0` or `v1.0.0`; GitHub
Actions builds it and attaches it to a release.

## Setting up

- **Heating:** sign in with your Hive email and password, then the code Hive texts you.
- **Websites:** add each web address.
- **GitHub:** create a classic personal access token with the `repo` and
  `read:org` scopes. If an organisation uses single sign-on, authorise the
  token for it.
- **Spotify:** create an app on the [Spotify developer dashboard](https://developer.spotify.com/dashboard),
  add `http://127.0.0.1:7373/spotify/callback` as a redirect URI, then paste its
  Client ID on the Settings page. No client secret is needed. Skip and pause need
  Spotify Premium.

## Good to know

- Hive has no official public API. Winston uses the same one the Hive app
  uses, so Hive could change it without notice.
- Passwords are never saved. The Hive sign-in and GitHub token are stored
  encrypted with Windows data protection in `%APPDATA%\Winston`, next to
  `winston.db`.
- Both parts listen on this PC only (127.0.0.1).

## Security

- Nothing in this repository holds credentials. Your Hive sign-in and GitHub
  token are entered on the Settings page and saved outside the project folder,
  in `%APPDATA%\Winston`, encrypted for your Windows account.
- The hub and dashboard accept connections from this PC only. There is no
  login screen, so do not expose either port to your network or the internet.
- Websites you visit cannot drive Winston: changes are only accepted from
  Winston's own pages, and both parts ignore requests addressed to any name
  other than this PC.
- The hub's API needs a secret that is made afresh each time it starts and
  kept in your own data folder, so only the dashboard can call it.
- Add-ons run with your access to the PC. Only switch on ones you trust.
- Give the GitHub token only the scopes listed above, and revoke it on GitHub
  if you stop using Winston.

## Disclaimer

Winston is a personal project. It is not affiliated with or endorsed by Hive,
British Gas or GitHub, and it relies on an unofficial Hive API that may stop
working at any time. Use it at your own risk.

## Adding a built-in module

For most ideas an [add-on](docs/ADDONS.md) is easier. Built-in modules are for
things that need more, such as a sign-in flow.

Each module is one Go file and one Ruby file, and nothing else needs to know
about it.

1. **Hub:** create `hub/<name>.go` with a type that implements `Module`
   (see `core.go`): `ID`, `Every`, `Poll`, `Routes` and `Summary`. Add it to
   the list in `main.go`. Use `app.db` for history and `app.saveSecret` for
   anything private. `websites.go` is the shortest example to copy.
2. **Dashboard:** create `dashboard/modules/<name>.rb`, call
   `add_module id: "<name>", title: "..."`, define its routes, and add it to
   the list at the bottom of `app.rb`. Views go in `dashboard/views/<name>/`.
3. **Settings (optional):** add `dashboard/views/<name>/_settings.erb` and it
   appears on the Settings page.

The home page card comes from the module's `Summary`, so it shows up
automatically.

## Development

    cd hub && go test ./... && go run . -demo
    cd dashboard && bundle install && bundle exec ruby app.rb

## Licence

MIT with the [Commons Clause](https://commonsclause.com/). In short: Winston is
free to use, change and share, including at work, but you may not sell it or
sell a product or service whose value comes mainly from it. See
[LICENSE](LICENSE) for the exact terms.

Versions published before this notice was added were MIT only. The bundled
Ruby, gems and fonts keep their own licences.
