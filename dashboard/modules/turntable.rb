# A menu link to the Spotify Turntable app, which runs on its own
# (github.com/OwainWilliams/spotifyTurntable, `npm run app`, port 4545).
# Winston only opens it; it has no page here. The tab appears while the app is
# running, unless it is hidden in Settings.
require "socket"

TURNTABLE_PORT = 4545
add_module(id: "turntable", title: "Turntable", path: "http://127.0.0.1:#{TURNTABLE_PORT}", target: "winston-turntable")

helpers do
  # Is anything answering on the Turntable's port? Checked at most every 10 seconds.
  def turntable_running?
    checked, running = $turntable
    return running if checked && Time.now - checked < 10
    running = begin
      Socket.tcp("127.0.0.1", TURNTABLE_PORT, connect_timeout: 0.3).close
      true
    rescue StandardError
      false
    end
    $turntable = [Time.now, running]
    running
  end
end

post "/turntable/hidden" do
  hub_do(:post, "/api/menu/hidden", { id: "turntable", hidden: params[:hidden] == "true" })
  redirect "/settings#turntable"
end
