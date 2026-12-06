package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// A pretend GitHub that answers the three kinds of query fetch makes.
func TestGitHubFetch(t *testing.T) {
	pr := `{"__typename":"PullRequest","number":7,"title":"Fix it","url":"https://github.com/acme/app/pull/7","isDraft":false,
		"updatedAt":"2026-12-05T10:00:00Z","author":{"login":"sam"},"repository":{"nameWithOwner":"acme/app"},
		"reviewDecision":"REVIEW_REQUIRED","commits":{"nodes":[{"commit":{"statusCheckRollup":{"state":"ERROR"}}}]}}`
	issue := `{"__typename":"Issue","number":3,"title":"Bug","url":"https://github.com/me/site/issues/3","updatedAt":"2026-12-06T10:00:00Z",
		"author":{"login":"me"},"repository":{"nameWithOwner":"me/site"},"comments":{"totalCount":2},"labels":{"nodes":[{"name":"bug"}]}}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer good" {
			w.WriteHeader(401)
			return
		}
		body, _ := io.ReadAll(r.Body)
		var in struct{ Variables struct{ Q string } }
		json.Unmarshal(body, &in)
		switch q := in.Variables.Q; {
		case q == "":
			io.WriteString(w, `{"data":{"viewer":{"login":"me","organizations":{"nodes":[{"login":"acme"}]}}}}`)
		case strings.Contains(q, "review-requested"), strings.Contains(q, "user:acme"):
			io.WriteString(w, `{"data":{"search":{"nodes":[`+pr+`]}}}`)
		default:
			io.WriteString(w, `{"data":{"search":{"nodes":[`+issue+`,{}]}}}`)
		}
	}))
	defer srv.Close()
	githubAPI = srv.URL

	if _, _, _, err := fetch("bad"); err == nil {
		t.Fatal("bad token should fail")
	}
	login, owners, items, err := fetch("good")
	if err != nil || login != "me" || len(owners) != 2 || len(items) != 2 {
		t.Fatalf("got %q %v %d items, err %v", login, owners, len(items), err)
	}
	if p := items[0]; p.Kind != "pr" || !p.NeedsYou || p.Checks != "FAILURE" || p.Review != "REVIEW_REQUIRED" || p.Repo != "acme/app" {
		t.Errorf("pull request wrong: %+v", p)
	}
	if i := items[1]; i.Kind != "issue" || !i.Mine || i.Comments != 2 || len(i.Labels) != 1 {
		t.Errorf("issue wrong: %+v", i)
	}
}
