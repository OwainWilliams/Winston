# Winston dashboard: draws the pages from the hub's local API.
#
# Each module lives in modules/<id>.rb with its views in views/<id>/.
# To add one: create the file, call add_module, list it at the bottom of this
# file, and add views/<id>/_settings.erb if it needs setup.
require "sinatra"
require "net/http"
require "json"

set :bind, ENV.fetch("WINSTON_BIND", "127.0.0.1")
set :port, ENV.fetch("WINSTON_PORT", "7373").to_i
set :server, :webrick
enable :sessions
set :show_exceptions, :after_handler
set :host_authorization, { permitted_hosts: [] } # local only; the bind address is the guard

HUB = URI(ENV.fetch("WINSTON_HUB", "http://127.0.0.1:7374"))
MODULES = [] # filled by add_module, in the order they appear in the menu

def add_module(id:, title:)
  MODULES << { id: id, title: title, path: "/#{id}" }
end

class HubDown < StandardError; end

helpers do
  def h(text) = Rack::Utils.escape_html(text.to_s)

  # Calls the hub. Returns [ok, parsed_json].
  def hub(method, path, body = nil)
    klass = { get: Net::HTTP::Get, post: Net::HTTP::Post, delete: Net::HTTP::Delete }.fetch(method)
    req = klass.new(path, "Content-Type" => "application/json")
    req.body = body.to_json if body
    res = Net::HTTP.start(HUB.host, HUB.port, open_timeout: 3, read_timeout: 60) { |http| http.request(req) }
    [res.is_a?(Net::HTTPSuccess), JSON.parse(res.body)]
  rescue Errno::ECONNREFUSED, Net::OpenTimeout, Net::ReadTimeout, JSON::ParserError
    raise HubDown
  end

  def hub_get(path) = hub(:get, path).last

  # Posts to the hub, remembers any error to show on the next page, returns ok.
  def hub_do(method, path, body = nil)
    ok, reply = hub(method, path, body)
    session[:notice] = reply["error"] unless ok
    ok
  end

  def ago(unix)
    return "not yet" unless unix && unix.positive?
    secs = Time.now.to_i - unix
    count, unit = if secs < 90 then [secs, "second"]
                  elsif secs < 5400 then [secs / 60, "minute"]
                  elsif secs < 172_800 then [secs / 3600, "hour"]
                  else [secs / 86_400, "day"]
                  end
    "#{count} #{unit}#{'s' unless count == 1} ago"
  end

  def here?(path) = path == "/" ? request.path_info == "/" : request.path_info.start_with?(path)

  def partial(name, locals = {}) = erb(name.to_sym, layout: false, locals: locals)
end

error HubDown do
  status 503
  erb :hub_down, layout: false
end

before { @notice = session.delete(:notice) }

get "/" do
  @refresh = true
  @summary = hub_get("/api/summary")
  @cards = @summary["modules"].filter_map do |s|
    if s["path"] # an add-on: the hub tells us its name and page
      s
    elsif (mod = MODULES.find { |m| m[:id] == s["id"] })
      s.merge("title" => mod[:title], "path" => s["level"] == "off" ? "/settings##{mod[:id]}" : mod[:path])
    end
  end
  erb :home
end

get "/settings" do
  @demo = hub_get("/api/summary")["demo"]
  erb :settings
end

# The modules, in menu order. Add new ones here.
%w[heating websites github addons].each { |name| require_relative "modules/#{name}" }
