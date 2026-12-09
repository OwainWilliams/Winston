# A menu link to the Spotify Turntable app, which runs on its own
# (github.com/OwainWilliams/spotifyTurntable, `npm run app`, port 4545).
# Winston only opens it; it has no page here.
add_module(id: "turntable", title: "Turntable", path: "http://127.0.0.1:4545", target: "winston-turntable")
