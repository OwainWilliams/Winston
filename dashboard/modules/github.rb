# GitHub: open pull requests and issues across your account and organisations.
add_module id: "github", title: "GitHub"

REVIEW = { "APPROVED" => %w[Approved ok], "CHANGES_REQUESTED" => ["Changes requested", "bad"], "REVIEW_REQUIRED" => ["Needs review", ""] }.freeze
CHECKS = { "SUCCESS" => ["Checks pass", "ok"], "FAILURE" => ["Checks failing", "bad"], "PENDING" => ["Checks running", ""] }.freeze

get "/github" do
  @refresh = true
  @github = hub_get("/api/github")
  @prs, @issues = @github["items"].partition { |i| i["kind"] == "pr" }
  erb :"github/index"
end

# The form sends the repos that are ticked; everything else is hidden.
post "/github/repos" do
  hub_do(:post, "/api/github/hidden", { hidden: Array(params[:all]) - Array(params[:show]) })
  redirect "/github"
end

post "/github/token" do
  redirect(hub_do(:post, "/api/github/token", { token: params[:token] }) ? "/github" : "/settings#github")
end

post "/github/disconnect" do
  hub(:post, "/api/github/logout")
  redirect "/settings#github"
end
