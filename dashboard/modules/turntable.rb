# Turntable: a Spotify player that runs in the browser. The page is itself a
# Spotify device (Web Playback SDK), so it reacts to changes instantly; see
# public/turntable.js. Nothing is stored by the hub: sign-in stays in the
# browser. It opens in its own window so the music keeps playing while you
# use the rest of Winston.
add_module(id: "turntable", title: "Turntable", target: "winston-turntable")

get "/turntable" do
  erb :"turntable/show", layout: false
end
