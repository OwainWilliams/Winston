# Spotify: a record player showing what is playing, with play/pause/skip.
add_module id: "spotify", title: "Spotify"

# Spotify only accepts loopback redirects written as an IP address, not "localhost".
def spotify_redirect = "http://127.0.0.1:#{settings.port}/spotify/callback"

get "/spotify" do
  @spotify = hub_get("/api/spotify")
  erb :"spotify/index"
end

# The page polls this so the record keeps up without a full reload.
get "/spotify/now" do
  content_type :json
  hub_get("/api/spotify").to_json
end

post "/spotify/control/:action" do
  content_type :json
  ok, reply = hub(:post, "/api/spotify/control/#{params[:action]}")
  status(ok ? 200 : 502)
  reply.to_json
end

# Step 1: send the browser to Spotify to approve Winston.
post "/spotify/connect" do
  ok, reply = hub(:post, "/api/spotify/auth", { clientid: params[:client_id], redirect: spotify_redirect })
  unless ok
    session[:notice] = reply["error"]
    redirect "/settings#spotify"
  end
  redirect reply["url"]
end

# Step 2: Spotify sends the browser back here with a one-time code.
get "/spotify/callback" do
  if params[:error] || params[:code].to_s.empty?
    session[:notice] = "Spotify did not connect#{": #{params[:error]}" if params[:error]}."
    redirect "/settings#spotify"
  end
  redirect(hub_do(:post, "/api/spotify/callback", { code: params[:code], state: params[:state] }) ? "/spotify" : "/settings#spotify")
end

post "/spotify/disconnect" do
  hub(:post, "/api/spotify/logout")
  redirect "/settings#spotify"
end
