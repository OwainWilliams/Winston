# Websites: is each site up, and how fast is it answering.
add_module id: "websites", title: "Websites"

helpers do
  # Response times as a small line.
  def sparkline(times)
    return "" if times.to_a.size < 2
    top = [times.max, 1].max.to_f
    pts = times.each_with_index.map { |ms, i| "#{(i * 120.0 / (times.size - 1)).round(1)} #{(30 - ms / top * 26).round(1)}" }
    %(<svg class="spark" viewBox="0 0 120 32" role="img" aria-label="Recent response times"><path d="M#{pts.join('L')}"/></svg>)
  end
end

get "/websites" do
  @refresh = true
  @sites = hub_get("/api/websites")["sites"]
  erb :"websites/index"
end

post "/websites" do
  hub_do(:post, "/api/websites", { name: params[:name], url: params[:url] })
  redirect "/settings#websites"
end

post "/websites/:id/delete" do
  hub_do(:delete, "/api/websites/#{params[:id].to_i}")
  redirect "/settings#websites"
end
