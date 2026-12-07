# Winston

A personal dashboard for Windows, in the spirit of a household butler: one
place to check on things and act on them. It runs entirely on your own PC.

![Winston home screen showing alerts across heating, websites and GitHub](docs/home.png)

| Module | What it does |
|---|---|
| **Heating** | Hive thermostat and radiator valves: temperatures, targets, modes, boost, schedule and history |
| **Websites** | Checks your sites every minute: up or down, response time, 24-hour history |
| **GitHub** | Open pull requests and issues across your account and every organisation you belong to, with review and check status |

| Heating | Websites |
|---|---|
| ![Heating page with thermostat gauge and radiators](docs/heating.png) | ![Websites page with 24-hour uptime strips](docs/websites.png) |

Screenshots show demo data.

## Install

Download **Winston-Setup.exe** from the
[latest release](https://github.com/OwainWilliams/Winston/releases/latest)
and run it. Nothing else needs installing: Ruby is bundled.

- Winston opens in its own window and sits in the system tray.
- The installer is not code-signed, so Windows shows a "Windows protected your
  PC" prompt the first time. Choose **More info**, then **Run anyway**.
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
- **addons/** holds the add-ons that come with Winston: Hello, System and Hue lights.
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

[MIT](LICENSE). Versions 1.0.0 and 1.0.1 were published with the Commons
Clause added; later versions are plain MIT. The bundled Ruby, gems and fonts
keep their own licences.

## Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io/),
certificate by [SignPath Foundation](https://signpath.org/).

- Committers, reviewers and approvers: [Owain Williams](https://github.com/OwainWilliams)
- Only installers built by GitHub Actions from this repository are signed, and
  each release is approved by hand.

Privacy: Winston runs on your PC and sends nothing to its author. It contacts
only the services you connect (Hive, GitHub, your websites, your add-ons) and,
once a day, GitHub to check for a new version.
