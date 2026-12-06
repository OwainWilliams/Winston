# A pretend Hue bridge for the build's test of the Hue add-on.
# Run with "https" to behave like a newer bridge, which has its own certificate.
require "webrick"
require "webrick/https"
require "json"

secure = ARGV[0] == "https"
extra = secure ? { SSLEnable: true, SSLCertName: [%w[CN localhost]] } : {}

groups = {
  "1" => { name: "Living room", type: "Room", lights: %w[1 2], on: true, bri: 127, xy: [0.4573, 0.41], colormode: "xy" },
  "2" => { name: "Büro", type: "Room", lights: %w[3], on: false, bri: nil },
  "3" => { name: "Films", type: "Entertainment", lights: %w[1], on: true, bri: 254 }
}
server = WEBrick::HTTPServer.new(Port: secure ? 8443 : 8099, BindAddress: "127.0.0.1", AccessLog: [], Logger: WEBrick::Log.new(File::NULL), **extra)
server.mount_proc "/api" do |req, res|
  res["Content-Type"] = "application/json"
  id = req.path[%r{groups/(\d+)}, 1]
  res.body =
    if req.request_method == "POST" && req.path == "/api" then [{ success: { username: "testkey" } }]
    elsif !req.path.start_with?("/api/testkey/") then [{ error: { type: 1, description: "unauthorized user" } }]
    elsif req.request_method == "PUT"
      change = JSON.parse(req.body)
      (id == "0" ? groups.values : [groups.fetch(id)]).each do |g|
        g[:on] = change["on"]
        g[:bri] = change["bri"] if change["bri"] && g[:bri]
        g[:xy], g[:colormode] = change["xy"], "xy" if change["xy"] && g[:xy]
        g[:colormode] = "ct" if change["ct"] && g[:xy]
      end
      [{ success: {} }]
    elsif req.request_method == "POST"
      new = JSON.parse(req.body.force_encoding("UTF-8"))
      if new["type"] == "Zone" && !secure # the old bridge does not know zones
        [{ error: { type: 7, description: "invalid value, Zone, for parameter, type" } }]
      else
        groups[(groups.size + 1).to_s] = { name: new["name"], type: new["type"], lights: new["lights"], on: false, bri: 100 }
        [{ success: { id: groups.size.to_s } }]
      end
    elsif req.request_method == "DELETE"
      groups.delete(id)
      [{ success: "deleted" }]
    elsif req.path.end_with?("/groups")
      groups.transform_values { |g| { name: g[:name], type: g[:type], lights: g[:lights], state: { any_on: g[:on], all_on: g[:on] }, action: { on: g[:on], bri: g[:bri], xy: g[:xy], colormode: g[:colormode] }.compact } }
    else
      { "1" => { name: "Lamp", productname: "Hue white lamp", state: { on: groups["1"][:on], bri: 127, reachable: true } },
        "2" => { name: "Ceiling", productname: "Hue color lamp", state: { on: groups["1"][:on], bri: 254, reachable: true } },
        "3" => { name: "Desk", productname: "Hue plug", state: { on: groups["2"][:on], reachable: false } } }
    end.to_json
end
server.start
