# Add-ons: pages drawn from whatever each add-on prints. See docs/ADDONS.md.

helpers do
  # Only real web links are turned into links.
  def safe_url(url) = url.to_s.match?(%r{\Ahttps?://}) ? url : nil
end

# The menu shows every add-on that is switched on.
before do
  next if request.path_info.start_with?("/style.css")
  @addons = hub_get("/api/addons")
  @menu_addons = @addons["addons"].select { |a| a["enabled"] }
end

get "/addons/:id" do
  @refresh = true
  @addon = @addons["addons"].find { |a| a["id"] == params[:id] && a["enabled"] } or halt 404, "No such add-on"
  @result = @addon["result"] || {}
  erb :"addons/show"
end

post "/addons/:id/enable" do
  hub_do(:post, "/api/addons/#{params[:id]}/enable", { enabled: params[:enabled] == "true" })
  redirect "/settings#addons"
end

post "/addons/:id/settings" do
  hub_do(:post, "/api/addons/#{params[:id]}/settings", { values: params[:values] || {} })
  redirect "/settings#addons"
end

post "/addons/:id/run" do
  hub_do(:post, "/api/addons/#{params[:id]}/run", { action: params[:action].to_s })
  redirect "/addons/#{params[:id]}"
end
