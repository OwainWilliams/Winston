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

## How it fits together

- **hub/** (Go) runs each module's checks, keeps history in a local SQLite
  file and serves a local API on port 7374.
- **dashboard/** (Ruby, Sinatra) draws the pages at <http://localhost:7373>.

## What you need

- [Go](https://go.dev/dl/) 1.24 or newer
- [Ruby](https://rubyinstaller.org/) 3.1 or newer (the "with Devkit" installer)

## Run it

Double-click `start.bat`. The first run builds the hub and installs the gems,
then opens the dashboard. Set each module up on the Settings page.

- `start.bat demo` runs with pretend data, no accounts needed.
- `install-startup.bat` makes it start when you sign in to Windows.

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
- Both parts listen on this PC only (127.0.0.1). To change the dashboard port,
  set `WINSTON_PORT` before starting.

## Security

- Nothing in this repository holds credentials. Your Hive sign-in and GitHub
  token are entered on the Settings page and saved outside the project folder,
  in `%APPDATA%\Winston`, encrypted for your Windows account.
- The hub and dashboard accept connections from this PC only. There is no
  login screen, so do not expose either port to your network or the internet.
- Give the GitHub token only the scopes listed above, and revoke it on GitHub
  if you stop using Winston.

## Disclaimer

Winston is a personal project. It is not affiliated with or endorsed by Hive,
British Gas or GitHub, and it relies on an unofficial Hive API that may stop
working at any time. Use it at your own risk.

## Adding a module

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

MIT. See [LICENSE](LICENSE).
