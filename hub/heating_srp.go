package main

// Amazon Cognito's flavour of SRP, which is how the Hive app signs in.

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"math/big"
	"strings"
	"time"
)

const nHex = "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD1" +
	"29024E088A67CC74020BBEA63B139B22514A08798E3404DD" +
	"EF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245" +
	"E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED" +
	"EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3D" +
	"C2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F" +
	"83655D23DCA3AD961C62F356208552BB9ED529077096966D" +
	"670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B" +
	"E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9" +
	"DE2BCBF6955817183995497CEA956AE515D2261898FA0510" +
	"15728E5A8AAAC42DAD33170D04507A33A85521ABDF1CBA64" +
	"ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7" +
	"ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6B" +
	"F12FFA06D98A0864D87602733EC86A64521F2B18177B200C" +
	"BBE117577A615D6C770988C0BAD946E208E24FA074E5AB31" +
	"43DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF"

var (
	bigN, _ = new(big.Int).SetString(nHex, 16)
	bigG    = big.NewInt(2)
	bigK    = hexToBig(hexHash("00" + nHex + "02"))
)

func hexToBig(s string) *big.Int {
	n, _ := new(big.Int).SetString(s, 16)
	return n
}

// padHex makes a hex string even-length and non-negative, as Cognito expects.
func padHex(s string) string {
	if len(s)%2 == 1 {
		return "0" + s
	}
	if strings.ContainsRune("89ABCDEFabcdef", rune(s[0])) {
		return "00" + s
	}
	return s
}

func padBig(n *big.Int) string { return padHex(n.Text(16)) }

func hashHex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func hexHash(h string) string {
	b, _ := hex.DecodeString(h)
	return hashHex(b)
}

type srp struct {
	a, A *big.Int
}

func newSRP() *srp {
	buf := make([]byte, 128)
	rand.Read(buf)
	a := new(big.Int).Mod(new(big.Int).SetBytes(buf), bigN)
	return &srp{a: a, A: new(big.Int).Exp(bigG, a, bigN)}
}

// key derives the 16-byte session key from the server's challenge values.
func (s *srp) key(poolName, userID, password, saltHex, bHex string) ([]byte, error) {
	B := hexToBig(bHex)
	if B == nil || new(big.Int).Mod(B, bigN).Sign() == 0 {
		return nil, errors.New("bad SRP_B from server")
	}
	u := hexToBig(hexHash(padBig(s.A) + padBig(B)))
	if u.Sign() == 0 {
		return nil, errors.New("bad SRP u value")
	}
	x := hexToBig(hexHash(padHex(saltHex) + hashHex([]byte(poolName+userID+":"+password))))
	base := new(big.Int).Sub(B, new(big.Int).Mul(bigK, new(big.Int).Exp(bigG, x, bigN)))
	base.Mod(base, bigN)
	exp := new(big.Int).Add(s.a, new(big.Int).Mul(u, x))
	S := new(big.Int).Exp(base, exp, bigN)

	ikm, _ := hex.DecodeString(padBig(S))
	salt, _ := hex.DecodeString(padBig(u))
	prk := hmacSum(salt, ikm)
	return hmacSum(prk, []byte("Caldera Derived Key\x01"))[:16], nil
}

func hmacSum(key, msg []byte) []byte {
	m := hmac.New(sha256.New, key)
	m.Write(msg)
	return m.Sum(nil)
}

// claim returns the timestamp and signature for the PASSWORD_VERIFIER reply.
func claim(key []byte, poolName, userID, secretBlockB64 string, now time.Time) (string, string, error) {
	block, err := base64.StdEncoding.DecodeString(secretBlockB64)
	if err != nil {
		return "", "", err
	}
	ts := now.UTC().Format("Mon Jan 2 15:04:05 UTC 2006")
	msg := append([]byte(poolName+userID), block...)
	msg = append(msg, ts...)
	return ts, base64.StdEncoding.EncodeToString(hmacSum(key, msg)), nil
}
