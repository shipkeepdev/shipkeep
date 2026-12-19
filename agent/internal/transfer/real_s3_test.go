//go:build integration

package transfer

// A backup sent to a real S3-compatible storage (ADR 0038, #229). The test plays the control plane:
// it starts the upload, signs its parts, and completes it once the copy succeeded. Run with
// `go test -tags integration ./agent/internal/transfer/`; the CI job "Agent against Docker and Caddy"
// starts the storage. SHIPKEEP_IT_S3 is its https address, SHIPKEEP_IT_S3_CA the certificate it
// shows, SHIPKEEP_IT_S3_KEY and SHIPKEEP_IT_S3_SECRET its credentials, and SHIPKEEP_IT_S3_BYTES,
// optional, the size of what is sent.

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"filippo.io/age"
	"google.golang.org/protobuf/types/known/durationpb"

	agentv1 "github.com/shipkeepdev/shipkeep/lib/gen/shipkeep/agent/v1"
)

const realBucket, realKey = "sk-it-backups", "shipkeep/019d0000-0000-7000-8000-0000000000b1.age"

// controlPlane holds the storage's credentials, as the control plane does, and signs with them.
type controlPlane struct {
	t           *testing.T
	base        *url.URL
	key, secret string
	client      *http.Client
	upload      string
}

// signed is the address of a request of the storage, presigned for valid (AWS Signature Version 4).
func (c *controlPlane) signed(method, path string, query url.Values, valid time.Duration) string {
	now := time.Now().UTC()
	day := now.Format("20060102")
	scope := day + "/us-east-1/s3/aws4_request"
	values := url.Values{"X-Amz-Algorithm": {"AWS4-HMAC-SHA256"}, "X-Amz-Credential": {c.key + "/" + scope}, "X-Amz-Date": {now.Format("20060102T150405Z")},
		"X-Amz-Expires": {strconv.Itoa(int(valid.Seconds()))}, "X-Amz-SignedHeaders": {"host"}}
	for name, value := range query {
		values[name] = value
	}
	encoded := strings.ReplaceAll(values.Encode(), "+", "%20")
	request := strings.Join([]string{method, path, encoded, "host:" + c.base.Host + "\n", "host", "UNSIGNED-PAYLOAD"}, "\n")
	sum := sha256.Sum256([]byte(request))
	sign := func(key []byte, text string) []byte {
		mac := hmac.New(sha256.New, key)
		_, _ = mac.Write([]byte(text))
		return mac.Sum(nil)
	}
	key := []byte("AWS4" + c.secret)
	for _, text := range []string{day, "us-east-1", "s3", "aws4_request", "AWS4-HMAC-SHA256\n" + now.Format("20060102T150405Z") + "\n" + scope + "\n" + hex.EncodeToString(sum[:])} {
		key = sign(key, text)
	}
	return c.base.String() + path + "?" + encoded + "&X-Amz-Signature=" + hex.EncodeToString(key)
}

// send sends one request of the control plane's own.
func (c *controlPlane) send(method, path string, query url.Values, headers map[string]string, body string) *http.Response {
	c.t.Helper()
	// Also once the test ended, to remove what it wrote.
	request, err := http.NewRequestWithContext(context.WithoutCancel(c.t.Context()), method, c.signed(method, path, query, 15*time.Minute), strings.NewReader(body))
	if err != nil {
		c.t.Fatal(err)
	}
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	response, err := c.client.Do(request)
	if err != nil {
		c.t.Fatal(err)
	}
	return response
}

// do sends a request and returns the status and the body of its answer.
func (c *controlPlane) do(method, path string, query url.Values, body string) (int, []byte) {
	c.t.Helper()
	response := c.send(method, path, query, nil, body)
	defer response.Body.Close() //nolint:errcheck // read-only body
	data, err := io.ReadAll(response.Body)
	if err != nil {
		c.t.Fatal(err)
	}
	return response.StatusCode, data
}

func (c *controlPlane) SignTransfer(_ context.Context, _ string, first, count uint32) (*agentv1.SignTransferResponse, error) {
	answer := &agentv1.SignTransferResponse{ValidFor: durationpb.New(15 * time.Minute)}
	for part := first; part < first+count; part++ {
		query := url.Values{"partNumber": {strconv.Itoa(int(part))}, "uploadId": {c.upload}}
		answer.Parts = append(answer.Parts, &agentv1.SignedPart{Number: part, Url: c.signed(http.MethodPut, "/"+realBucket+"/"+realKey, query, 15*time.Minute)})
	}
	return answer, nil
}

// start begins an upload of the archive.
func (c *controlPlane) start() {
	c.t.Helper()
	status, body := c.do(http.MethodPost, "/"+realBucket+"/"+realKey, url.Values{"uploads": {""}}, "")
	var created struct {
		UploadID string `xml:"UploadId"`
	}
	if err := xml.Unmarshal(body, &created); status != http.StatusOK || err != nil || created.UploadID == "" {
		c.t.Fatalf("start the upload: %d %s", status, body)
	}
	c.upload = created.UploadID
}

type listedPart struct {
	PartNumber int
	ETag       string
	Size       int64
}

// parts are those the storage holds, page by page.
func (c *controlPlane) parts() (all []listedPart) {
	c.t.Helper()
	for marker := "0"; ; {
		status, body := c.do(http.MethodGet, "/"+realBucket+"/"+realKey, url.Values{"uploadId": {c.upload}, "part-number-marker": {marker}}, "")
		var page struct {
			IsTruncated          bool
			NextPartNumberMarker string
			Part                 []listedPart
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

// stream is size bytes that can be made again, without holding them.
func stream(size int64) io.Reader {
	return io.LimitReader(rand.NewChaCha8([32]byte{1}), size)
}

func realStorage(t *testing.T) (*controlPlane, *Client) {
	t.Helper()
	address := os.Getenv("SHIPKEEP_IT_S3")
	if address == "" {
		t.Skip("SHIPKEEP_IT_S3 names no storage")
	}
	base, err := url.Parse(address)
	if err != nil {
		t.Fatal(err)
	}
	certificate, err := os.ReadFile(os.Getenv("SHIPKEEP_IT_S3_CA")) //nolint:gosec // the test's own setting
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(certificate) {
		t.Fatal("no certificate in SHIPKEEP_IT_S3_CA")
	}
	trust := &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots}
	control := &controlPlane{t: t, base: base, key: os.Getenv("SHIPKEEP_IT_S3_KEY"), secret: os.Getenv("SHIPKEEP_IT_S3_SECRET"),
		client: &http.Client{Transport: &http.Transport{TLSClientConfig: trust}}}
	if status, body := control.do(http.MethodPut, "/"+realBucket, nil, ""); status != http.StatusOK && status != http.StatusConflict {
		t.Fatalf("create the bucket: %d %s", status, body)
	}
	// The storage is on the loopback, which no configuration can open.
	client := New(control, slog.New(slog.NewTextHandler(os.Stderr, nil)), netip.MustParsePrefix("127.0.0.0/8"))
	client.tls = trust
	return control, client
}

func TestRealS3KeepsAnArchiveOnlyItsTargetOpens(t *testing.T) {
	control, client := realStorage(t)
	size := int64(40<<20 + 7)
	if text := os.Getenv("SHIPKEEP_IT_S3_BYTES"); text != "" {
		var err error
		if size, err = strconv.ParseInt(text, 10, 64); err != nil {
			t.Fatal(err)
		}
	}
	identity, err := age.GenerateHybridIdentity()
	if err != nil {
		t.Fatal(err)
	}
	job, err := NewJob(testAction, &agentv1.S3Target{EndpointHost: control.base.Host, ObjectKey: realKey, Recipient: identity.Recipient().String(), FirstLine: testLine, PartSizeBytes: 16 << 20})
	if err != nil {
		t.Fatal(err)
	}
	control.start()
	var peak uint64
	result, err := client.Upload(t.Context(), job, func(_ context.Context, archive io.Writer) error {
		source, piece, stats := stream(size), make([]byte, 1<<20), runtime.MemStats{}
		for {
			n, err := source.Read(piece)
			if _, failed := archive.Write(piece[:n]); failed != nil {
				return failed
			}
			runtime.ReadMemStats(&stats)
			peak = max(peak, stats.HeapInuse)
			if errors.Is(err, io.EOF) {
				return nil
			}
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%d bytes in %d parts in %v, %d MiB of heap at most", result.Size, result.Parts, result.Duration.Round(time.Millisecond), peak>>20)
	if peak > 80<<20 {
		t.Errorf("%d MiB of heap for parts of 16 MiB", peak>>20)
	}

	// The storage holds what the copy reported: the control plane compares before it completes.
	var stored int64
	complete := strings.Builder{}
	listed := control.parts()
	for _, part := range listed {
		stored += part.Size
		fmt.Fprintf(&complete, "<Part><PartNumber>%d</PartNumber><ETag>%s</ETag></Part>", part.PartNumber, part.ETag)
	}
	if len(listed) != int(result.Parts) || stored != result.Size {
		t.Fatalf("the storage holds %d parts of %d bytes, the copy says %+v", len(listed), stored, result)
	}
	if status, body := control.do(http.MethodPost, "/"+realBucket+"/"+realKey, url.Values{"uploadId": {control.upload}}, "<CompleteMultipartUpload>"+complete.String()+"</CompleteMultipartUpload>"); status != http.StatusOK || bytes.Contains(body, []byte("<Error>")) {
		t.Fatalf("complete: %d %s", status, body)
	}
	t.Cleanup(func() { control.do(http.MethodDelete, "/"+realBucket+"/"+realKey, nil, "") })

	// Read back, it has the size and the SHA-256 of the copy, and opens to what was sent.
	response := control.send(http.MethodGet, "/"+realBucket+"/"+realKey, nil, nil, "")
	defer response.Body.Close() //nolint:errcheck // read-only body
	archive := sha256.New()
	opened, err := age.Decrypt(io.TeeReader(response.Body, archive), identity)
	if err != nil {
		t.Fatal(err)
	}
	line := make([]byte, len(testLine)+1)
	if _, err := io.ReadFull(opened, line); err != nil || string(line) != testLine+"\n" {
		t.Fatalf("first line %q: %v", line, err)
	}
	got, want := sha256.New(), sha256.New()
	if n, err := io.Copy(got, opened); err != nil || n != size {
		t.Fatalf("opened %d bytes of %d: %v", n, size, err)
	}
	_, _ = io.Copy(want, stream(size))
	if !bytes.Equal(got.Sum(nil), want.Sum(nil)) || hex.EncodeToString(archive.Sum(nil)) != result.SHA256 {
		t.Fatal("the archive is not the one that was sent")
	}
}

// An upload the control plane aborted takes no more parts, and one that fails leaves no object.
func TestRealS3UploadThatWasAbortedTakesNothing(t *testing.T) {
	control, client := realStorage(t)
	identity, err := age.GenerateHybridIdentity()
	if err != nil {
		t.Fatal(err)
	}
	job, err := NewJob(testAction, &agentv1.S3Target{EndpointHost: control.base.Host, ObjectKey: realKey, Recipient: identity.Recipient().String(), FirstLine: testLine, PartSizeBytes: 16 << 20})
	if err != nil {
		t.Fatal(err)
	}
	control.start()
	// The storage compares a part with its Content-MD5, although the address does not sign that header.
	wrong := control.send(http.MethodPut, "/"+realBucket+"/"+realKey, url.Values{"partNumber": {"1"}, "uploadId": {control.upload}}, map[string]string{"Content-MD5": "1B2M2Y8AsgTpgAmY7PhCfg=="}, "not empty")
	if _ = wrong.Body.Close(); wrong.StatusCode != http.StatusBadRequest {
		t.Fatalf("a changed part is taken: %d", wrong.StatusCode)
	}
	_, err = client.Upload(t.Context(), job, func(_ context.Context, archive io.Writer) error {
		for piece := range 4 {
			if piece == 2 {
				if status, body := control.do(http.MethodDelete, "/"+realBucket+"/"+realKey, url.Values{"uploadId": {control.upload}}, ""); status != http.StatusNoContent { //nolint:contextcheck // the control plane's request, not the copy's
					return fmt.Errorf("abort: %d %s", status, body)
				}
			}
			if _, err := io.Copy(archive, stream(16<<20)); err != nil {
				return err
			}
		}
		return nil
	})
	if !errors.Is(err, ErrStorageRefused) {
		t.Fatalf("an aborted upload: %v", err)
	}
	if status, _ := control.do(http.MethodGet, "/"+realBucket+"/"+realKey, nil, ""); status != http.StatusNotFound {
		t.Fatalf("an object is there: %d", status)
	}
}
