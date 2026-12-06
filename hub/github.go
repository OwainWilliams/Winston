package main

// GitHub module: open pull requests and issues across your account and organisations.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

var githubAPI = "https://api.github.com/graphql"

type GitHub struct {
	app      *App
	mu       sync.Mutex
	token    string
	login    string
	owners   []string
	items    []Item
	hidden   map[string]bool // repos the user has chosen not to see
	lastPoll time.Time
	lastErr  string
}

type Item struct {
	Kind     string   `json:"kind"` // "pr" or "issue"
	Repo     string   `json:"repo"` // "owner/name"
	Number   int      `json:"number"`
	Title    string   `json:"title"`
	URL      string   `json:"url"`
	Author   string   `json:"author"`
	Updated  int64    `json:"updated"`
	Draft    bool     `json:"draft"`
	Review   string   `json:"review"` // APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED or ""
	Checks   string   `json:"checks"` // SUCCESS, FAILURE, PENDING or ""
	NeedsYou bool     `json:"needs_you"`
	Mine     bool     `json:"mine"`
	Comments int      `json:"comments"`
	Labels   []string `json:"labels"`
}

func newGitHub(app *App) *GitHub {
	g := &GitHub{app: app, token: string(app.loadSecret("github-token")), hidden: map[string]bool{}}
	var hidden []string
	json.Unmarshal(app.loadSecret("github-hidden"), &hidden)
	for _, r := range hidden {
		g.hidden[r] = true
	}
	if app.demo {
		g.token, g.login, g.owners, g.items = "demo", "you", []string{"you", "your-company"}, demoItems()
		g.lastPoll = time.Now()
	}
	return g
}

func (g *GitHub) ID() string           { return "github" }
func (g *GitHub) Every() time.Duration { return 5 * time.Minute }

const viewerQuery = `{ viewer { login organizations(first: 50) { nodes { login } } } }`

const searchQuery = `query($q: String!) { search(query: $q, type: ISSUE, first: 100) { nodes {
  __typename
  ... on PullRequest { number title url isDraft updatedAt author { login } repository { nameWithOwner }
    reviewDecision commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } }
  ... on Issue { number title url updatedAt author { login } repository { nameWithOwner }
    comments { totalCount } labels(first: 5) { nodes { name } } }
} } }`

type ghNode struct {
	Typename       string `json:"__typename"`
	Number         int
	Title, URL     string
	IsDraft        bool
	UpdatedAt      time.Time
	Author         struct{ Login string }
	Repository     struct{ NameWithOwner string }
	ReviewDecision string
	Commits        struct {
		Nodes []struct {
			Commit struct {
				StatusCheckRollup *struct{ State string }
			}
		}
	}
	Comments struct{ TotalCount int }
	Labels   struct{ Nodes []struct{ Name string } }
}

type ghData struct {
	Viewer struct {
		Login         string
		Organizations struct{ Nodes []struct{ Login string } }
	}
	Search struct{ Nodes []ghNode }
}

// graphql runs one query. GitHub can return data and errors together (for
// example when an organisation has not authorised the token), so both come back.
func graphql(token, query string, vars map[string]any) (*ghData, error) {
	body, _ := json.Marshal(map[string]any{"query": query, "variables": vars})
	req, _ := http.NewRequest("POST", githubAPI, bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, errors.New("could not reach GitHub")
	}
	defer resp.Body.Close()
	if resp.StatusCode == 401 {
		return nil, errors.New("GitHub did not accept that token.")
	}
	var out struct {
		Data    *ghData
		Errors  []struct{ Message string }
		Message string // set when GitHub refuses the whole request
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil || (out.Data == nil && len(out.Errors) == 0) {
		if out.Message != "" {
			return nil, errors.New(out.Message)
		}
		return nil, fmt.Errorf("unexpected reply from GitHub (HTTP %d)", resp.StatusCode)
	}
	if len(out.Errors) > 0 {
		return out.Data, errors.New(out.Errors[0].Message)
	}
	return out.Data, nil
}

func (n ghNode) item(login string) Item {
	it := Item{Kind: "issue", Repo: n.Repository.NameWithOwner, Number: n.Number, Title: n.Title, URL: n.URL,
		Author: n.Author.Login, Updated: n.UpdatedAt.Unix(), Mine: n.Author.Login == login, Comments: n.Comments.TotalCount, Labels: []string{}}
	for _, l := range n.Labels.Nodes {
		it.Labels = append(it.Labels, l.Name)
	}
	if n.Typename == "PullRequest" {
		it.Kind, it.Draft, it.Review = "pr", n.IsDraft, n.ReviewDecision
		if len(n.Commits.Nodes) > 0 && n.Commits.Nodes[0].Commit.StatusCheckRollup != nil {
			switch s := n.Commits.Nodes[0].Commit.StatusCheckRollup.State; s {
			case "SUCCESS", "PENDING":
				it.Checks = s
			case "FAILURE", "ERROR":
				it.Checks = "FAILURE"
			}
		}
	}
	return it
}

// fetch reads who you are, then everything open under you and each of your organisations.
func fetch(token string) (login string, owners []string, items []Item, err error) {
	d, err := graphql(token, viewerQuery, nil)
	if d == nil || d.Viewer.Login == "" {
		if err == nil {
			err = errors.New("GitHub did not say who this token belongs to")
		}
		return "", nil, nil, err
	}
	login = d.Viewer.Login
	owners = []string{login}
	for _, o := range d.Viewer.Organizations.Nodes {
		owners = append(owners, o.Login)
	}

	// Ask everything at once: the reviews waiting for you, then one search per owner.
	queries := []string{"is:open is:pr archived:false review-requested:@me"}
	for _, o := range owners {
		queries = append(queries, "is:open archived:false sort:updated-desc user:"+o)
	}
	replies := make([]*ghData, len(queries))
	errs := make([]error, len(queries))
	var wg sync.WaitGroup
	for i, q := range queries {
		wg.Add(1)
		go func() {
			defer wg.Done()
			replies[i], errs[i] = graphql(token, searchQuery, map[string]any{"q": q})
		}()
	}
	wg.Wait()

	var warn error
	needs := map[string]bool{}
	if replies[0] != nil {
		for _, n := range replies[0].Search.Nodes {
			needs[n.URL] = true
		}
	} else {
		warn = errs[0]
	}
	items = []Item{}
	for i, o := range owners {
		d, err := replies[i+1], errs[i+1]
		if err != nil {
			warn = fmt.Errorf("%s: %w", o, err)
		}
		if d == nil {
			continue
		}
		for _, n := range d.Search.Nodes {
			if n.URL == "" {
				continue
			}
			it := n.item(login)
			it.NeedsYou = needs[it.URL]
			items = append(items, it)
		}
	}
	sort.SliceStable(items, func(i, j int) bool {
		if items[i].NeedsYou != items[j].NeedsYou {
			return items[i].NeedsYou
		}
		return items[i].Updated > items[j].Updated
	})
	return login, owners, items, warn
}

func (g *GitHub) Poll() {
	g.mu.Lock()
	token := g.token
	g.mu.Unlock()
	if token == "" || g.app.demo {
		return
	}
	login, owners, items, err := fetch(token)
	g.mu.Lock()
	defer g.mu.Unlock()
	g.lastErr = ""
	if err != nil {
		g.lastErr = err.Error()
		log.Println("GitHub check:", err)
	}
	if login != "" {
		g.login, g.owners, g.items, g.lastPoll = login, owners, items, time.Now()
	}
}

// shown returns the items in repos that have not been hidden. Call with the lock held.
func (g *GitHub) shown() []Item {
	out := []Item{}
	for _, it := range g.items {
		if !g.hidden[it.Repo] {
			out = append(out, it)
		}
	}
	return out
}

func (g *GitHub) Summary() Summary {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.token == "" {
		return Summary{Headline: "Not connected", Detail: "Add a GitHub token in Settings", Level: "off"}
	}
	if g.login == "" && g.lastErr != "" {
		return Summary{Headline: "Can't reach GitHub", Detail: g.lastErr, Level: "warn"}
	}
	var prs, issues, needs int
	for _, it := range g.shown() {
		if it.Kind == "pr" {
			prs++
		} else {
			issues++
		}
		if it.NeedsYou {
			needs++
		}
	}
	s := Summary{Headline: fmt.Sprintf("%d open %s", prs, plural(prs, "pull request", "pull requests")),
		Detail: fmt.Sprintf("%d open %s", issues, plural(issues, "issue", "issues")), Level: "ok"}
	if needs > 0 {
		s.Level = "warn"
		s.Detail = fmt.Sprintf("%d waiting for your review · %s", needs, s.Detail)
	}
	return s
}

func (g *GitHub) Routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/github", func(w http.ResponseWriter, r *http.Request) {
		g.mu.Lock()
		defer g.mu.Unlock()
		// Every repo with something open, plus hidden ones, so they can be shown again.
		count := map[string]int{}
		for r := range g.hidden {
			count[r] = 0
		}
		for _, it := range g.items {
			count[it.Repo]++
		}
		type repo struct {
			Name   string `json:"name"`
			Open   int    `json:"open"`
			Hidden bool   `json:"hidden"`
		}
		repos := []repo{}
		for name, n := range count {
			repos = append(repos, repo{name, n, g.hidden[name]})
		}
		sort.Slice(repos, func(i, j int) bool { return strings.ToLower(repos[i].Name) < strings.ToLower(repos[j].Name) })
		out := map[string]any{"connected": g.token != "", "login": g.login, "owners": g.owners, "items": g.shown(), "repos": repos, "error": g.lastErr}
		if !g.lastPoll.IsZero() {
			out["last_poll"] = g.lastPoll.Unix()
		}
		reply(w, 200, out)
	})

	mux.HandleFunc("POST /api/github/hidden", func(w http.ResponseWriter, r *http.Request) {
		var in struct{ Hidden []string }
		json.NewDecoder(r.Body).Decode(&in)
		data, _ := json.Marshal(in.Hidden)
		if err := g.app.saveSecret("github-hidden", data); err != nil {
			fail(w, 500, err)
			return
		}
		g.mu.Lock()
		g.hidden = map[string]bool{}
		for _, name := range in.Hidden {
			g.hidden[name] = true
		}
		g.mu.Unlock()
		reply(w, 200, map[string]bool{"ok": true})
	})

	mux.HandleFunc("POST /api/github/token", func(w http.ResponseWriter, r *http.Request) {
		var in struct{ Token string }
		json.NewDecoder(r.Body).Decode(&in)
		token := strings.TrimSpace(in.Token)
		login, owners, items, err := fetch(token)
		if login == "" {
			fail(w, 400, err)
			return
		}
		if err := g.app.saveSecret("github-token", []byte(token)); err != nil {
			fail(w, 500, err)
			return
		}
		g.mu.Lock()
		g.token, g.login, g.owners, g.items, g.lastPoll, g.lastErr = token, login, owners, items, time.Now(), ""
		if err != nil {
			g.lastErr = err.Error()
		}
		g.mu.Unlock()
		reply(w, 200, map[string]string{"login": login})
	})

	mux.HandleFunc("POST /api/github/logout", func(w http.ResponseWriter, r *http.Request) {
		g.app.deleteSecret("github-token")
		g.mu.Lock()
		g.token, g.login, g.owners, g.items, g.lastErr = "", "", nil, nil, ""
		g.mu.Unlock()
		reply(w, 200, map[string]bool{"ok": true})
	})
}

func demoItems() []Item {
	ago := func(h int) int64 { return time.Now().Add(-time.Duration(h) * time.Hour).Unix() }
	items := []Item{
		{Kind: "pr", Repo: "your-company/website", Number: 212, Title: "Add booking form validation", Author: "sam", Updated: ago(1), Review: "REVIEW_REQUIRED", Checks: "SUCCESS", NeedsYou: true, Labels: []string{}},
		{Kind: "pr", Repo: "your-company/api", Number: 87, Title: "Cache product lookups", Author: "you", Mine: true, Updated: ago(3), Review: "APPROVED", Checks: "SUCCESS", Labels: []string{}},
		{Kind: "pr", Repo: "you/blog", Number: 14, Title: "New post: heating my house with Go", Author: "you", Mine: true, Draft: true, Updated: ago(20), Checks: "PENDING", Labels: []string{}},
		{Kind: "pr", Repo: "your-company/website", Number: 208, Title: "Upgrade image pipeline", Author: "priya", Updated: ago(30), Review: "CHANGES_REQUESTED", Checks: "FAILURE", Labels: []string{}},
		{Kind: "issue", Repo: "your-company/api", Number: 91, Title: "Timeouts on the orders endpoint", Author: "priya", Updated: ago(2), Comments: 4, Labels: []string{"bug"}},
		{Kind: "issue", Repo: "you/blog", Number: 9, Title: "RSS feed is missing summaries", Author: "you", Mine: true, Updated: ago(50), Comments: 1, Labels: []string{}},
		{Kind: "issue", Repo: "your-company/website", Number: 199, Title: "Footer links wrap badly on phones", Author: "sam", Updated: ago(75), Labels: []string{"design"}},
	}
	for i := range items {
		items[i].URL = "https://github.com/" + items[i].Repo
	}
	return items
}
