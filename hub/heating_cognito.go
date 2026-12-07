package main

// Signing in to Hive (Amazon Cognito): password, text message code, token refresh.

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math/big"
	"net/http"
	"regexp"
	"strings"
	"time"
)

// Session is what we keep on disk between runs. The password is never stored.
type Session struct {
	PoolID       string    `json:"pool_id"`
	ClientID     string    `json:"client_id"`
	IDToken      string    `json:"id_token"`
	RefreshToken string    `json:"refresh_token"`
	DeviceKey    string    `json:"device_key,omitempty"`
	Expires      time.Time `json:"expires"`
}

// pendingLogin holds a sign-in that is waiting for the text message code.
type pendingLogin struct {
	poolID, clientID, userID, session string
}

var errNeedCode = errors.New("text message code needed")

// Hive publishes its Cognito pool and client ids on its sign-in page.
func hiveLoginInfo() (poolID, clientID string, err error) {
	resp, err := httpClient.Get("https://sso.hivehome.com/")
	if err != nil {
		return "", "", err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	pool := regexp.MustCompile(`HiveSSOPoolId\s*=\s*['"]([^'"]+)['"]`).FindSubmatch(body)
	client := regexp.MustCompile(`HiveSSOPublicCognitoClientId\s*=\s*['"]([^'"]+)['"]`).FindSubmatch(body)
	if pool == nil || client == nil {
		return "", "", errors.New("could not read sign-in details from sso.hivehome.com")
	}
	return string(pool[1]), string(client[1]), nil
}

func cognito(poolID, action string, in map[string]any) (map[string]any, error) {
	region := strings.SplitN(poolID, "_", 2)[0]
	body, _ := json.Marshal(in)
	req, _ := http.NewRequest("POST", "https://cognito-idp."+region+".amazonaws.com/", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/x-amz-json-1.1")
	req.Header.Set("X-Amz-Target", "AWSCognitoIdentityProviderService."+action)
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var out map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return nil, fmt.Errorf("unexpected reply from Hive sign-in (HTTP %d)", resp.StatusCode)
	}
	if resp.StatusCode != 200 {
		kind, _ := out["__type"].(string)
		switch {
		case strings.Contains(kind, "UserNotFound"), strings.Contains(kind, "NotAuthorized"):
			return nil, &refusedError{detail: strings.TrimSpace(kind + " " + str(out, "message"))}
		case strings.Contains(kind, "CodeMismatch"), strings.Contains(kind, "ExpiredCode"):
			return nil, errors.New("That code was wrong or has expired. Sign in again for a new one.")
		}
		msg, _ := out["message"].(string)
		return nil, fmt.Errorf("Hive sign-in failed: %s %s", kind, msg)
	}
	return out, nil
}

// refusedError is Hive saying no: wrong details when signing in, or a saved
// sign-in it no longer accepts. detail is Hive's own wording, for the log.
type refusedError struct{ detail string }

func (e *refusedError) Error() string {
	return "Hive did not accept those details. Check them and try again."
}

func str(m map[string]any, k string) string { s, _ := m[k].(string); return s }
func obj(m map[string]any, k string) map[string]any {
	o, _ := m[k].(map[string]any)
	return o
}

// login starts a sign-in. It returns a Session, or errNeedCode plus a pendingLogin.
func login(email, password string) (*Session, *pendingLogin, error) {
	poolID, clientID, err := hiveLoginInfo()
	if err != nil {
		return nil, nil, err
	}
	poolName := strings.SplitN(poolID, "_", 2)[1]
	s := newSRP()
	out, err := cognito(poolID, "InitiateAuth", map[string]any{
		"AuthFlow": "USER_SRP_AUTH", "ClientId": clientID,
		"AuthParameters": map[string]string{"USERNAME": email, "SRP_A": s.A.Text(16)},
	})
	if err != nil {
		return nil, nil, err
	}
	if str(out, "ChallengeName") != "PASSWORD_VERIFIER" {
		return nil, nil, fmt.Errorf("unsupported sign-in step %q", str(out, "ChallengeName"))
	}
	p := obj(out, "ChallengeParameters")
	userID := str(p, "USER_ID_FOR_SRP")
	key, err := s.key(poolName, userID, password, str(p, "SALT"), str(p, "SRP_B"))
	if err != nil {
		return nil, nil, err
	}
	ts, sig, err := claim(key, poolName, userID, str(p, "SECRET_BLOCK"), time.Now())
	if err != nil {
		return nil, nil, err
	}
	out, err = cognito(poolID, "RespondToAuthChallenge", map[string]any{
		"ClientId": clientID, "ChallengeName": "PASSWORD_VERIFIER",
		"ChallengeResponses": map[string]string{
			"TIMESTAMP": ts, "USERNAME": userID,
			"PASSWORD_CLAIM_SECRET_BLOCK": str(p, "SECRET_BLOCK"), "PASSWORD_CLAIM_SIGNATURE": sig,
		},
	})
	if err != nil {
		return nil, nil, err
	}
	switch str(out, "ChallengeName") {
	case "":
		return sessionFrom(out, &Session{PoolID: poolID, ClientID: clientID})
	case "SMS_MFA":
		return nil, &pendingLogin{poolID, clientID, userID, str(out, "Session")}, errNeedCode
	}
	return nil, nil, fmt.Errorf("unsupported sign-in step %q", str(out, "ChallengeName"))
}

func (p *pendingLogin) confirm(code string) (*Session, error) {
	out, err := cognito(p.poolID, "RespondToAuthChallenge", map[string]any{
		"ClientId": p.clientID, "ChallengeName": "SMS_MFA", "Session": p.session,
		"ChallengeResponses": map[string]string{"SMS_MFA_CODE": code, "USERNAME": p.userID},
	})
	if err != nil {
		return nil, err
	}
	s, _, err := sessionFrom(out, &Session{PoolID: p.poolID, ClientID: p.clientID})
	return s, err
}

// refresh swaps the long-lived refresh token for a new one-hour id token.
func (s *Session) refresh() error {
	params := map[string]string{"REFRESH_TOKEN": s.RefreshToken}
	if s.DeviceKey != "" {
		params["DEVICE_KEY"] = s.DeviceKey
	}
	out, err := cognito(s.PoolID, "InitiateAuth", map[string]any{
		"AuthFlow": "REFRESH_TOKEN_AUTH", "ClientId": s.ClientID, "AuthParameters": params,
	})
	if err != nil {
		return err
	}
	_, _, err = sessionFrom(out, s)
	return err
}

func sessionFrom(out map[string]any, s *Session) (*Session, *pendingLogin, error) {
	r := obj(out, "AuthenticationResult")
	if str(r, "IdToken") == "" {
		return nil, nil, errors.New("Hive sign-in returned no token")
	}
	s.IDToken = str(r, "IdToken")
	if rt := str(r, "RefreshToken"); rt != "" {
		s.RefreshToken = rt
	}
	if dev := obj(r, "NewDeviceMetadata"); str(dev, "DeviceKey") != "" {
		s.DeviceKey = str(dev, "DeviceKey")
		// Hive only keeps a sign-in going for a device that has registered itself.
		// Without this the saved sign-in stops working when its first token runs out.
		if err := confirmDevice(s.PoolID, str(r, "AccessToken"), s.DeviceKey, str(dev, "DeviceGroupKey")); err != nil {
			log.Println("could not register this PC with Hive:", err)
		}
	}
	secs, _ := r["ExpiresIn"].(float64)
	if secs == 0 {
		secs = 3600
	}
	s.Expires = time.Now().Add(time.Duration(secs) * time.Second)
	return s, nil, nil
}

// confirmDevice registers this PC as a remembered device on the Hive account,
// the same way the Hive app does on a new phone. The device gets a random
// password that Hive stores a verifier for; Winston never needs it again.
func confirmDevice(poolID, accessToken, deviceKey, groupKey string) error {
	random := make([]byte, 56)
	rand.Read(random)
	password := base64.StdEncoding.EncodeToString(random[:40])
	salt := padHex(hex.EncodeToString(random[40:]))
	x := hexToBig(hexHash(salt + hashHex([]byte(groupKey+deviceKey+":"+password))))
	verifier := padBig(new(big.Int).Exp(bigG, x, bigN))
	b64 := func(h string) string {
		b, _ := hex.DecodeString(h)
		return base64.StdEncoding.EncodeToString(b)
	}
	out, err := cognito(poolID, "ConfirmDevice", map[string]any{
		"AccessToken": accessToken, "DeviceKey": deviceKey, "DeviceName": "Winston",
		"DeviceSecretVerifierConfig": map[string]string{"Salt": b64(salt), "PasswordVerifier": b64(verifier)},
	})
	if err != nil {
		return err
	}
	if ask, _ := out["UserConfirmationNecessary"].(bool); ask {
		_, err = cognito(poolID, "UpdateDeviceStatus", map[string]any{
			"AccessToken": accessToken, "DeviceKey": deviceKey, "DeviceRememberedStatus": "remembered",
		})
	}
	return err
}
