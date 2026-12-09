# Add-ons: pages drawn from whatever each add-on prints. See docs/ADDONS.md.

helpers do
  # Only real web links are turned into links.
  def safe_url(url) = url.to_s.match?(%r{\Ahttps?://}) ? url : nil

  # Colours from an add-on are only used when they are a plain #rrggbb.
  def hex_color(value) = value.to_s.match?(/\A#\h{6}\z/) ? value : "#ffffff"
end

# The menu shows the built-in modules and every add-on that is switched on,
# in the order the hub has saved (it sorts the home cards the same way).
# One call to the hub covers everything the frame of the page needs.
before do
  next if request.post?
  @addons = hub_get("/api/shell")
  @demo = @addons["demo"]
  tabs = MODULES.map { |m| { id: m[:id], title: m[:title], path: m[:path], target: m[:target] } } +
         @addons["addons"].select { |a| a["enabled"] }.map { |a| { id: "addon-#{a['id']}", title: a["name"], path: "/addons/#{a['id']}" } }
  # Leave out tabs that are hidden in Settings, and links to apps that are not running.
  tabs.reject! { |t| @addons["hidden"].to_a.include?(t[:id]) || (t[:id] == "turntable" && !turntable_running?) }
  order = @addons["order"]
  @menu = tabs.sort_by.with_index { |t, i| [order.index(t[:id]) || order.size, i] }
end

# Saves the order after a tab has been dragged.
post "/menu" do
  hub(:post, "/api/menu", { order: Array(params[:order]) })
  204
end

get "/addons/:id" do
  @refresh = true
  @addon = @addons["addons"].find { |a| a["id"] == params[:id] && a["enabled"] } or halt 404, "No such add-on"
  @refresh_every = @addon["every_seconds"].to_i if @addon["every_seconds"].to_i.positive?
  @result = @addon["result"] || {}
  erb :"addons/show"
end

post "/addons/:id/enable" do
  hub_do(:post, "/api/addons/#{params[:id]}/enable", { enabled: params[:enabled] == "true" })
  redirect "/settings#addons"
end

post "/addons/:id/remove" do
  hub_do(:post, "/api/addons/#{params[:id]}/remove")
  redirect "/settings#addons"
end

# Installs or updates an add-on from the market.
post "/market/:id/install" do
  hub_do(:post, "/api/market/#{params[:id]}/install")
  redirect "/settings#addons"
end

post "/market/refresh" do
  hub_get("/api/market?fresh=1")
  redirect "/settings#market"
end

post "/addons/:id/settings" do
  hub_do(:post, "/api/addons/#{params[:id]}/settings", { values: params[:values] || {} })
  redirect "/settings#addons"
end

post "/addons/:id/run" do
  # Anything filled in on the page goes along too; ticked boxes become "a,b,c".
  inputs = params[:input].is_a?(Hash) ? params[:input].to_h { |k, v| [k, Array(v).join(",")] } : {}
  hub_do(:post, "/api/addons/#{params[:id]}/run", { action: params[:action].to_s, inputs: inputs })
  redirect "/addons/#{params[:id]}"
end
