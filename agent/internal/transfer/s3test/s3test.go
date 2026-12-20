//go:build integration

// Package s3test plays the control plane against a real S3-compatible storage, for the agent's
// integration tests (ADR 0038, #229, #230): it holds the storage's credentials, starts an upload, signs
// its parts, lists them and completes it, and signs what reads an archive back. SHIPKEEP_IT_S3 is the storage's https address, SHIPKEEP_IT_S3_CA
// the certificate it shows, SHIPKEEP_IT_S3_KEY and SHIPKEEP_IT_S3_SECRET its credentials. The CI job
// "Agent against Docker and Caddy" starts one.
package s3test

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/types/known/durationpb"

	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const bucket = "sk-it-backups"

// storage bounds each request, its answer's body included: a storage that hangs fails its test.
var storage = http.Client{Timeout: 5 * time.Minute}

// The whole test binary trusts the storage's certificate, as a server whose operator added it would:
// Go reads this variable once, so it is set before anything connects.
func init() {
	if certificate := os.Getenv("SHIPKEEP_IT_S3_CA"); certificate != "" {
		_ = os.Setenv("SSL_CERT_FILE", certificate)
	}
}

// ControlPlane signs one archive with the storage's credentials, as the control plane does.
type ControlPlane struct {
	t    *testing.T
	base *url.URL
	// Key is the archive's object key.
	Key    string
	upload string
}

// New is the control plane of the archive key, removed with the test; it skips a test without storage.
func New(t *testing.T, key string) *ControlPlane {
	t.Helper()
	address := os.Getenv("SHIPKEEP_IT_S3")
	if address == "" {
		t.Skip("SHIPKEEP_IT_S3 names no storage")
	}
	base, err := url.Parse(address)
	if err != nil {
		t.Fatal(err)
	}
	c := &ControlPlane{t: t, base: base, Key: key}
	if status, body := c.read(c.send(http.MethodPut, "/"+bucket, nil, nil, "")); status != http.StatusOK && status != http.StatusConflict { //nolint:bodyclose // read closes it
		t.Fatalf("create the bucket: %d %s", status, body)
	}
	t.Cleanup(func() { c.read(c.Do(http.MethodDelete, nil, nil, "")) }) //nolint:bodyclose // read closes it
	return c
}

// Host is the host every signed address names.
func (c *ControlPlane) Host() string { return c.base.Host }

// signed is the address of a request of the storage, presigned (AWS Signature Version 4). span, when
// given, is the Range header the request must then have.
func (c *ControlPlane) signed(method, path string, query url.Values, span string) string {
	now := time.Now().UTC()
	day, at := now.Format("20060102"), now.Format("20060102T150405Z")
	scope := day + "/us-east-1/s3/aws4_request"
	headers, names := "host:"+c.base.Host+"\n", "host"
	if span != "" {
		headers, names = headers+"range:"+span+"\n", "host;range"
	}
	values := url.Values{"X-Amz-Algorithm": {"AWS4-HMAC-SHA256"}, "X-Amz-Credential": {os.Getenv("SHIPKEEP_IT_S3_KEY") + "/" + scope}, "X-Amz-Date": {at}, "X-Amz-Expires": {"900"}, "X-Amz-SignedHeaders": {names}}
	for name, value := range query {
		values[name] = value
	}
	encoded := strings.ReplaceAll(values.Encode(), "+", "%20")
	sum := sha256.Sum256([]byte(strings.Join([]string{method, path, encoded, headers, names, "UNSIGNED-PAYLOAD"}, "\n")))
	key := []byte("AWS4" + os.Getenv("SHIPKEEP_IT_S3_SECRET"))
	for _, text := range []string{day, "us-east-1", "s3", "aws4_request", "AWS4-HMAC-SHA256\n" + at + "\n" + scope + "\n" + hex.EncodeToString(sum[:])} {
		mac := hmac.New(sha256.New, key)
		_, _ = mac.Write([]byte(text))
		key = mac.Sum(nil)
	}
	return c.base.String() + path + "?" + encoded + "&X-Amz-Signature=" + hex.EncodeToString(key)
}

func (c *ControlPlane) send(method, path string, query url.Values, headers map[string]string, body string) *http.Response {
	c.t.Helper()
	// Also once the test ended, to remove what it wrote.
	request, err := http.NewRequestWithContext(context.WithoutCancel(c.t.Context()), method, c.signed(method, path, query, ""), strings.NewReader(body))
	if err != nil {
		c.t.Fatal(err)
	}
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	response, err := storage.Do(request)
	if err != nil {
		c.t.Fatal(err)
	}
	return response
}

func (c *ControlPlane) read(response *http.Response) (int, []byte) {
	c.t.Helper()
	defer response.Body.Close() //nolint:errcheck // read-only body
	data, err := io.ReadAll(response.Body)
	if err != nil {
		c.t.Fatal(err)
	}
	return response.StatusCode, data
}

// Do sends one request of the control plane's own about the archive. The caller closes the answer.
func (c *ControlPlane) Do(method string, query url.Values, headers map[string]string, body string) *http.Response {
	c.t.Helper()
	return c.send(method, "/"+bucket+"/"+c.Key, query, headers, body)
}

// Upload is the query that names the upload under way, and part when it is not 0.
func (c *ControlPlane) Upload(part uint32) url.Values {
	query := url.Values{"uploadId": {c.upload}}
	if part != 0 {
		query.Set("partNumber", strconv.Itoa(int(part)))
	}
	return query
}

// Start begins an upload of the archive.
func (c *ControlPlane) Start() {
	c.t.Helper()
	status, body := c.read(c.Do(http.MethodPost, url.Values{"uploads": {""}}, nil, "")) //nolint:bodyclose // read closes it
	var created struct {
		UploadID string `xml:"UploadId"`
	}
	if err := xml.Unmarshal(body, &created); status != http.StatusOK || err != nil || created.UploadID == "" {
		c.t.Fatalf("start the upload: %d %s", status, body)
	}
	c.upload = created.UploadID
	// A test that stops here leaves none of its parts: the removal of the archive keeps an upload.
	upload := url.Values{"uploadId": {created.UploadID}}
	c.t.Cleanup(func() {
		if status, body := c.read(c.Do(http.MethodDelete, upload, nil, "")); status != http.StatusNoContent && status != http.StatusNotFound { //nolint:bodyclose // read closes it
			c.t.Errorf("drop the upload: %d %s", status, body)
		}
	})
}

// SignTransfer answers as the gateway's call does (transfer.Signer).
func (c *ControlPlane) SignTransfer(_ context.Context, _ string, first, count uint32) (*agentv1.SignTransferResponse, error) {
	answer := &agentv1.SignTransferResponse{ValidFor: durationpb.New(15 * time.Minute)}
	for part := first; part < first+count; part++ {
		answer.Parts = append(answer.Parts, &agentv1.SignedPart{Number: part, Url: c.signed(http.MethodPut, "/"+bucket+"/"+c.Key, c.Upload(part), "")})
	}
	return answer, nil
}

// Reader signs what reads an archive of size bytes back, in ranges of partSize (transfer.Signer).
type Reader struct {
	*ControlPlane
	Size, PartSize int64
}

// SignTransfer answers as the gateway's call does for a restore.
func (r Reader) SignTransfer(_ context.Context, _ string, first, count uint32) (*agentv1.SignTransferResponse, error) {
	answer := &agentv1.SignTransferResponse{ValidFor: durationpb.New(15 * time.Minute)}
	for part := first; part < first+count; part++ {
		from := int64(part-1) * r.PartSize
		span := fmt.Sprintf("bytes=%d-%d", from, min(from+r.PartSize, r.Size)-1)
		answer.Parts = append(answer.Parts, &agentv1.SignedPart{Number: part, Url: r.signed(http.MethodGet, "/"+bucket+"/"+r.Key, nil, span)})
	}
	return answer, nil
}

// Put replaces the archive by data, as whoever can write to the bucket may.
func (c *ControlPlane) Put(data []byte) {
	c.t.Helper()
	if status, body := c.read(c.Do(http.MethodPut, nil, nil, string(data))); status != http.StatusOK { //nolint:bodyclose // read closes it
		c.t.Fatalf("write the archive: %d %s", status, body)
	}
}

// Get is the archive as the bucket holds it.
func (c *ControlPlane) Get() []byte {
	c.t.Helper()
	status, body := c.read(c.Do(http.MethodGet, nil, nil, "")) //nolint:bodyclose // read closes it
	if status != http.StatusOK {
		c.t.Fatalf("read the archive: %d", status)
	}
	return body
}

type part struct {
	PartNumber int
	ETag       string
	Size       int64
}

func (c *ControlPlane) parts() (all []part) {
	c.t.Helper()
	for marker := "0"; ; {
		query := c.Upload(0)
		query.Set("part-number-marker", marker)
		status, body := c.read(c.Do(http.MethodGet, query, nil, "")) //nolint:bodyclose // read closes it
		var page struct {
			IsTruncated          bool
			NextPartNumberMarker string
			Part                 []part
		}
		if err := xml.Unmarshal(body, &page); status != http.StatusOK || err != nil {
			c.t.Fatalf("list the parts: %d %s", status, body)
		}
		if all = append(all, page.Part...); !page.IsTruncated {
			return all
		}
		marker = page.NextPartNumberMarker
	}
}

// Complete compares what the storage holds with what the copy reported, as the control plane does,
// then completes the upload.
func (c *ControlPlane) Complete(parts uint32, size int64) {
	c.t.Helper()
	var stored int64
	list := strings.Builder{}
	listed := c.parts()
	for _, part := range listed {
		stored += part.Size
		fmt.Fprintf(&list, "<Part><PartNumber>%d</PartNumber><ETag>%s</ETag></Part>", part.PartNumber, part.ETag)
	}
	if len(listed) != int(parts) || stored != size {
		c.t.Fatalf("the storage holds %d parts of %d bytes, the copy says %d of %d", len(listed), stored, parts, size)
	}
	status, body := c.read(c.Do(http.MethodPost, c.Upload(0), nil, "<CompleteMultipartUpload>"+list.String()+"</CompleteMultipartUpload>")) //nolint:bodyclose // read closes it
	if status != http.StatusOK || strings.Contains(string(body), "<Error>") {
		c.t.Fatalf("complete the upload: %d %s", status, body)
	}
}

// Abort drops the upload and every part of it.
func (c *ControlPlane) Abort() error {
	if status, body := c.read(c.Do(http.MethodDelete, c.Upload(0), nil, "")); status != http.StatusNoContent { //nolint:bodyclose // read closes it
		return fmt.Errorf("abort the upload: %d %s", status, body)
	}
	return nil
}

// Stored reports whether the bucket holds the archive.
func (c *ControlPlane) Stored() bool {
	status, _ := c.read(c.Do(http.MethodHead, nil, nil, "")) //nolint:bodyclose // read closes it
	if status != http.StatusOK && status != http.StatusNotFound {
		c.t.Fatalf("ask for the archive: %d", status)
	}
	return status == http.StatusOK
}
