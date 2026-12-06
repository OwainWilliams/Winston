# A pretend Hue bridge for the build's test of the Hue add-on.
require "webrick"
require "json"

on = { "1" => true, "2" => false }
server = WEBrick::HTTPServer.new(Port: 8099, BindAddress: "127.0.0.1", AccessLog: [], Logger: WEBrick::Log.new(File::NULL))
server.mount_proc "/api" do |req, res|
  res["Content-Type"] = "application/json"
  res.body =
    if req.request_method == "POST" then [{ success: { username: "testkey" } }]
    elsif !req.path.start_with?("/api/testkey/") then [{ error: { type: 1, description: "unauthorized user" } }]
    elsif req.request_method == "PUT"
      id = req.path[%r{groups/(\d+)/action}, 1]
      value = JSON.parse(req.body)["on"]
      id == "0" ? on.each_key { |k| on[k] = value } : on[id] = value
      [{ success: {} }]
    elsif req.path.end_with?("/groups")
      { "1" => { name: "Living room", type: "Room", lights: %w[1 2], state: { any_on: on["1"], all_on: on["1"] } },
        "2" => { name: "Büro", type: "Room", lights: %w[3], state: { any_on: on["2"], all_on: on["2"] } },
        "3" => { name: "Hidden group", type: "LightGroup", lights: %w[1], state: { any_on: true, all_on: true } } }
    else
      { "1" => { name: "Lamp", productname: "Hue white lamp", state: { on: on["1"], bri: 127, reachable: true } },
        "2" => { name: "Ceiling", productname: "Hue color lamp", state: { on: on["1"], bri: 254, reachable: true } },
        "3" => { name: "Desk", productname: "Hue plug", state: { on: on["2"], reachable: false } } }
    end.to_json
end
server.start
