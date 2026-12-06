package main

import (
	"bytes"
	"encoding/hex"
	"math/big"
	"testing"
)

// Plays the server side of SRP and checks both ends agree on the key.
func TestSRPAgreesWithServer(t *testing.T) {
	pool, user, pass, salt := "SamNfoWtf", "someone", "correct horse", "a1b2c3d4e5f6"
	c := newSRP()

	x := hexToBig(hexHash(padHex(salt) + hashHex([]byte(pool+user+":"+pass))))
	v := new(big.Int).Exp(bigG, x, bigN)
	b := big.NewInt(0).SetBytes(bytes.Repeat([]byte{0x5a}, 64))
	B := new(big.Int).Mul(bigK, v)
	B.Add(B, new(big.Int).Exp(bigG, b, bigN)).Mod(B, bigN)

	got, err := c.key(pool, user, pass, salt, B.Text(16))
	if err != nil {
		t.Fatal(err)
	}

	u := hexToBig(hexHash(padBig(c.A) + padBig(B)))
	S := new(big.Int).Exp(v, u, bigN)
	S.Mul(S, c.A).Mod(S, bigN).Exp(S, b, bigN)
	ikm, _ := hex.DecodeString(padBig(S))
	us, _ := hex.DecodeString(padBig(u))
	want := hmacSum(hmacSum(us, ikm), []byte("Caldera Derived Key\x01"))[:16]

	if !bytes.Equal(got, want) {
		t.Fatalf("keys differ: %x vs %x", got, want)
	}
	if wrong, _ := c.key(pool, user, "wrong", salt, B.Text(16)); bytes.Equal(wrong, want) {
		t.Fatal("wrong password produced the same key")
	}
}
