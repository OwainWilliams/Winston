# Heating: Hive thermostat and radiator valves.
add_module id: "heating", title: "Heating"

MODES = { "SCHEDULE" => "Schedule", "MANUAL" => "Manual", "OFF" => "Off" }.freeze

helpers do
  def deg(value) = format("%.1f°", value)

  def state_of(device)
    return "Offline" unless device["online"]
    return "Boost" if device["mode"] == "BOOST"
    return "Off" if device["mode"] == "OFF"
    device["heating"] ? "Heating" : "Idle"
  end

  def signal_word(percent)
    return "unknown" if percent.negative?
    percent >= 70 ? "good" : percent >= 40 ? "fair" : "weak"
  end

  def hours_text(hours)
    mins = (hours * 60).round
    "#{mins / 60} h #{format('%02d', mins % 60)} min"
  end

  # Temperature and target lines with heating-on bars, as an inline SVG.
  def line_chart(readings)
    return %(<p class="muted">No history yet. Readings appear here after a few minutes.</p>) if readings.size < 2

    step = (readings.size / 300.0).ceil
    pts = readings.each_slice(step).map(&:first)
    t0, t1 = pts.first["t"], pts.last["t"]
    values = pts.flat_map { |r| [r["temp"], r["target"]] }
    lo, hi = values.min.floor - 1, values.max.ceil + 1
    x = ->(t) { (40 + (t - t0) * 580.0 / (t1 - t0)).round(1) }
    y = ->(v) { (180 - (v - lo) * 160.0 / (hi - lo)).round(1) }

    temp = pts.map { |r| "#{x[r['t']]} #{y[r['temp']]}" }.join("L")
    target = "M#{x[t0]} #{y[pts.first['target']]}" + pts.drop(1).map { |r| "H#{x[r['t']]}V#{y[r['target']]}" }.join
    grid = lo.step(hi, [(hi - lo) / 4, 1].max).map do |v|
      %(<path d="M40 #{y[v]}H620" class="grid"/><text x="32" y="#{y[v] + 4}" text-anchor="end">#{v}°</text>)
    end
    ticks = (0..4).map do |i|
      t = t0 + (t1 - t0) * i / 4
      %(<text x="#{x[t]}" y="216" text-anchor="middle">#{i == 4 ? 'Now' : Time.at(t).strftime('%H:%M')}</text>)
    end
    bars = pts.each_cons(2).select { |a, _| a["heating"] }.map do |a, b|
      %(<rect x="#{x[a['t']]}" y="188" width="#{(x[b['t']] - x[a['t']]).round(1) + 0.3}" height="6"/>)
    end

    <<~SVG
      <svg class="chart" viewBox="0 0 640 220" role="img" aria-label="Temperature and target over time">
        #{grid.join}#{ticks.join}
        <path d="#{target}" class="target"/>
        <path d="M#{temp}V180H40Z" class="area"/><path d="M#{temp}" class="temp"/>
        <circle cx="#{x[t1]}" cy="#{y[pts.last['temp']]}" r="5" class="dot"/>
        <g class="boiler">#{bars.join}</g>
      </svg>
    SVG
  end
end

get "/heating" do
  @refresh = true
  @heating = hub_get("/api/heating")
  @devices = @heating["devices"]
  @thermostat = @devices.find { |d| d["kind"] == "thermostat" }
  @radiators = @devices.select { |d| d["kind"] == "radiator" }
  @main = @thermostat || @devices.first
  @history = @main ? hub_get("/api/heating/devices/#{@main['id']}/history?hours=24") : []
  erb :"heating/index"
end

get "/heating/room/:id" do
  @refresh = true
  @heating = hub_get("/api/heating")
  @device = @heating["devices"].find { |d| d["id"] == params[:id] } or halt 404, "No such device"
  @history = hub_get("/api/heating/devices/#{@device['id']}/history?hours=24")
  @week = hub_get("/api/heating/devices/#{@device['id']}/week")
  erb :"heating/room"
end

# Controls: each button is a small form that posts here.
post "/heating/devices/:id/:action" do
  body = case params[:action]
         when "target" then { target: params[:target].to_f }
         when "mode" then { mode: params[:mode] }
         when "boost" then { minutes: 30 }
         else halt 404
         end
  hub_do(:post, "/api/heating/devices/#{params[:id]}/#{params[:action]}", body)
  redirect back
end

post "/heating/connect" do
  ok, reply = hub(:post, "/api/heating/login", { email: params[:email], password: params[:password] })
  session[:notice] = reply["error"] unless ok
  redirect(ok && reply["status"] == "connected" ? "/heating" : "/settings#heating")
end

post "/heating/connect/code" do
  redirect(hub_do(:post, "/api/heating/login/code", { code: params[:code].to_s.strip }) ? "/heating" : "/settings#heating")
end

post "/heating/disconnect" do
  hub(:post, "/api/heating/logout")
  redirect "/settings#heating"
end
