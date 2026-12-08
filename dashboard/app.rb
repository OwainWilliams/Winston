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
# Only answer when addressed as this PC. A hostile website can point its own
# name at 127.0.0.1 to get a browser to read a local service; this stops that.
set :host_authorization, { permitted_hosts: ["localhost", "127.0.0.1", "::1", settings.bind] }
# The stylesheet, fonts and icon rarely change, so let the browser keep them.
# The stylesheet link carries a version, so an update is still picked up.
set :static_cache_control, [:private, { max_age: 60 * 60 * 24 * 30 }]
STYLE_VERSION = File.mtime(File.join(__dir__, "public", "style.css")).to_i

# The hub only answers callers that know its secret, which it writes to the
# user's own data folder each time it starts.
TOKEN_FILE = File.join(
  ENV["WINSTON_DATA"] ||
    if ENV["APPDATA"] then File.join(ENV["APPDATA"], "Winston")
    elsif RUBY_PLATFORM.include?("darwin") then File.join(Dir.home, "Library", "Application Support", "Winston")
    else File.join(ENV["XDG_CONFIG_HOME"] || File.join(Dir.home, ".config"), "Winston")
    end,
  "hub-token"
)
$hub_token = nil

HUB = URI(ENV.fetch("WINSTON_HUB", "http://127.0.0.1:7374"))
MODULES = [] # filled by add_module, in the order they appear in the menu

def add_module(id:, title:, path: "/#{id}", target: nil)
  MODULES << { id: id, title: title, path: path, target: target }
end

class HubDown < StandardError; end

helpers do
  def h(text) = Rack::Utils.escape_html(text.to_s)

  # Calls the hub. Returns [ok, parsed_json].
  def hub(method, path, body = nil)
    klass = { get: Net::HTTP::Get, post: Net::HTTP::Post, delete: Net::HTTP::Delete }.fetch(method)
    res = nil
    2.times do
      $hub_token ||= File.read(TOKEN_FILE).strip rescue nil
      req = klass.new(path, "Content-Type" => "application/json", "Authorization" => "Bearer #{$hub_token}")
      req.body = body.to_json if body
      res = Net::HTTP.start(HUB.host, HUB.port, open_timeout: 3, read_timeout: 60) { |http| http.request(req) }
      break unless res.code == "401"
      $hub_token = nil # the hub has restarted with a new secret; read it again
    end
    raise HubDown if res.code == "401"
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
    return %(<span class="ago">not yet</span>) unless unix && unix.positive?
    secs = Time.now.to_i - unix
    count, unit = if secs < 90 then [secs, "second"]
                  elsif secs < 5400 then [secs / 60, "minute"]
                  elsif secs < 172_800 then [secs / 3600, "hour"]
                  else [secs / 86_400, "day"]
                  end
    # Marked up so the page can tell "only the clock moved" from a real change.
    %(<span class="ago">#{count} #{unit}#{'s' unless count == 1} ago</span>)
  end

  def here?(path) = path == "/" ? request.path_info == "/" : request.path_info.start_with?(path)

  def partial(name, locals = {}) = erb(name.to_sym, layout: false, locals: locals)
end

error HubDown do
  status 503
  erb :hub_down, layout: false
end

before { @notice = session.delete(:notice) }

# Changes are only accepted from Winston's own pages. Browsers say where a
# request came from, so a button on some other website is turned away.
before do
  next unless request.post?
  from = URI(request.env["HTTP_ORIGIN"] || request.referer.to_s) rescue nil
  halt 403, "Changes are only accepted from Winston's own pages." unless from&.host && "#{from.host}:#{from.port}" == request.host_with_port
end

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

# Updates: the hub does the checking and installing.
post "/update/check" do
  hub_do(:post, "/api/update/check")
  redirect "/settings#updates"
end

post "/update/install" do
  ok, @update = hub(:post, "/api/update/install")
  unless ok
    session[:notice] = @update["error"]
    redirect "/settings#updates"
  end
  erb :updating
end

get "/update/status" do
  content_type :json
  hub_get("/api/update").to_json
end

get "/settings" do
  erb :settings
end

# The modules, in menu order. Add new ones here.
%w[heating websites github addons turntable].each { |name| require_relative "modules/#{name}" }
