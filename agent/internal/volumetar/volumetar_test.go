package volumetar

import (
	"archive/tar"
	"bytes"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"
	"testing/iotest"
	"time"
)

// entry is one entry of a test's archive. A name Go's writer would refuse or change is written as is.
type entry struct {
	tar.Header
	body string
}

func dir(name string) entry {
	return entry{Header: tar.Header{Typeflag: tar.TypeDir, Name: name, Mode: 0o755}}
}
func file(name string) entry { return full(name, "data") }
func full(name, body string) entry {
	return entry{Header: tar.Header{Typeflag: tar.TypeReg, Name: name, Mode: 0o644}, body: body}
}
func link(kind byte, name, target string) entry {
	return entry{Header: tar.Header{Typeflag: kind, Name: name, Linkname: target, Mode: 0o777}}
}
func special(kind byte, name string) entry {
	return entry{Header: tar.Header{Typeflag: kind, Name: name, Mode: 0o600, Devmajor: 1, Devminor: 3}}
}

// with adds extended header records to an entry.
func with(e entry, records map[string]string) entry {
	e.PAXRecords = records
	return e
}

func archiveOf(t testing.TB, entries ...entry) []byte {
	t.Helper()
	var out bytes.Buffer
	w := tar.NewWriter(&out)
	for _, e := range entries {
		header := e.Header
		header.Size, header.Format = int64(len(e.body)), tar.FormatPAX
		if err := w.WriteHeader(&header); err != nil {
			t.Fatalf("%q: %v", e.Name, err)
		}
		if _, err := io.WriteString(w, e.body); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func entriesOf(t testing.TB, data []byte) []entry {
	t.Helper()
	var found []entry
	r := tar.NewReader(bytes.NewReader(data))
	for {
		header, err := r.Next()
		if errors.Is(err, io.EOF) {
			return found
		}
		if err != nil {
			t.Fatal(err)
		}
		body, err := io.ReadAll(r)
		if err != nil {
			t.Fatal(err)
		}
		found = append(found, entry{Header: *header, body: string(body)})
	}
}

func pack(data []byte) ([]byte, error) {
	var out bytes.Buffer
	err := Pack(&out, bytes.NewReader(data))
	return out.Bytes(), err
}

func unpack(data []byte) ([]byte, error) {
	var out bytes.Buffer
	err := Unpack(&out, bytes.NewReader(data), "volume")
	return out.Bytes(), err
}

// everything is a volume as Docker archives one: with "./" in front, depth first, names in order.
func everything() []entry {
	at := time.Unix(981173106, 0)
	root := dir("./")
	root.Mode, root.Uid, root.Gid, root.ModTime = 0o1777, 33, 34, at
	owned := full("./d/f", "hello")
	owned.Mode, owned.Uid, owned.Gid, owned.Uname, owned.ModTime = 0o4755, 70, 4294967294, "postgres", at
	owned.PAXRecords = map[string]string{"SCHILY.xattr.security.capability": "\x01\x00\x00\x02\x00\x04", "SCHILY.xattr.user.note": "a\x00b"}
	long := strings.Repeat("n", 255)
	return []entry{
		root, file("./.wh.gone"), link(tar.TypeSymlink, "./abs", "/etc/passwd"), dir("./d/"), owned, link(tar.TypeLink, "./d/g", "./d/f"),
		link(tar.TypeSymlink, "./d/up", "../../../x"), dir("./d.x/"), file("./d.x/a b\nc"), dir("./" + long + "/"), file("./" + long + "/" + long),
		special(tar.TypeFifo, "./pipe"), file("./\xff\xfe"),
	}
}

func TestAVolumeComesBackAsItWas(t *testing.T) {
	archive, err := pack(archiveOf(t, everything()...))
	if err != nil {
		t.Fatal(err)
	}
	// One byte at a time: nothing depends on how the archive comes.
	var out bytes.Buffer
	if err := Unpack(&out, iotest.OneByteReader(bytes.NewReader(archive)), "volume"); err != nil {
		t.Fatal(err)
	}
	want, kept, back := everything(), entriesOf(t, archive), entriesOf(t, out.Bytes())
	if len(kept) != len(want) || len(back) != len(want) {
		t.Fatalf("%d entries, then %d, then %d", len(want), len(kept), len(back))
	}
	for i, w := range want {
		for prefix, got := range map[string]entry{"./": kept[i], "volume/": back[i]} {
			name := prefix + strings.TrimPrefix(w.Name, "./")
			target := w.Linkname
			if w.Typeflag == tar.TypeLink {
				target = prefix + strings.TrimPrefix(target, "./")
			}
			if got.Name != name || got.Typeflag != w.Typeflag || got.Linkname != target || got.body != w.body || got.Mode != w.Mode ||
				got.Uid != w.Uid || got.Gid != w.Gid || !w.ModTime.IsZero() && !got.ModTime.Equal(w.ModTime) {
				t.Errorf("%q came back as %+v", w.Name, got)
			}
			if got.Uname != "" || got.Gname != "" {
				t.Errorf("%q names its owner %q", w.Name, got.Uname)
			}
			for key, value := range w.PAXRecords {
				if got.PAXRecords[key] != value {
					t.Errorf("%q lost %s", w.Name, key)
				}
			}
		}
	}
}

// oversized is an archive whose only file says it holds more than any archive has.
func oversized(t *testing.T) []byte {
	var out bytes.Buffer
	w := tar.NewWriter(&out)
	for _, header := range []tar.Header{{Typeflag: tar.TypeDir, Name: "./"}, {Typeflag: tar.TypeReg, Name: "./huge", Size: 1 << 60}} {
		if err := w.WriteHeader(&header); err != nil {
			t.Fatal(err)
		}
	}
	return append(out.Bytes(), bytes.Repeat([]byte("x"), 4096)...)
}

// hostile are archives no volume ever made. None of them is restored, and none is kept as a backup:
// what cannot be restored is worth nothing.
func hostile(t *testing.T) map[string][]byte {
	root := dir("./")
	cases := map[string][]entry{
		"no root":                      {file("./a")},
		"an empty archive":             {},
		"the root is a link":           {link(tar.TypeSymlink, "./", "/etc")},
		"the root twice":               {root, dir("./")},
		"an absolute path":             {root, file("/etc/cron.d/x")},
		"an absolute directory":        {root, dir("/etc/")},
		"a parent":                     {root, file("../x")},
		"a parent in the middle":       {root, dir("./a/"), file("./a/../../x")},
		"a parent that comes back":     {root, dir("./a/"), file("./a/../b")},
		"a dot in the middle":          {root, dir("./a/"), file("./a/./b")},
		"an empty segment":             {root, dir("./a/"), file("./a//b")},
		"only dots":                    {root, file("./..")},
		"two dots in front":            {root, file("././a")},
		"a name too long":              {root, file("./" + strings.Repeat("n", 256))},
		"a path too long":              deep(root),
		"a file twice":                 {root, file("./a"), file("./a")},
		"a directory twice":            {root, dir("./a/"), dir("./a/")},
		"a file, then a directory":     {root, file("./a"), dir("./a/")},
		"a file over a link":           {root, link(tar.TypeSymlink, "./a", "/etc/passwd"), file("./a")},
		"a file through a link":        {root, link(tar.TypeSymlink, "./a", "/etc"), file("./a/passwd")},
		"a file through a file":        {root, file("./a"), file("./a/b")},
		"a directory through a link":   {root, link(tar.TypeSymlink, "./a", ".."), dir("./a/b/"), file("./a/b/c")},
		"a file before its directory":  {root, file("./a/b"), dir("./a/")},
		"a directory that was left":    {root, dir("./a/"), dir("./b/"), file("./a/x")},
		"names out of order":           {root, file("./b"), file("./a")},
		"a symbolic link to nothing":   {root, link(tar.TypeSymlink, "./a", "")},
		"a symbolic link too long":     {root, link(tar.TypeSymlink, "./a", strings.Repeat("x", 4097))},
		"a hard link out":              {root, link(tar.TypeLink, "./a", "/etc/shadow")},
		"a hard link up":               {root, link(tar.TypeLink, "./a", "../../etc/shadow")},
		"a hard link to the root":      {root, link(tar.TypeLink, "./a", "./")},
		"a hard link to nothing":       {root, link(tar.TypeLink, "./a", "")},
		"a hard link to itself":        {root, link(tar.TypeLink, "./a", "./a")},
		"a hard link to what follows":  {root, link(tar.TypeLink, "./a", "./b"), file("./b")},
		"a hard link through a link":   {root, link(tar.TypeSymlink, "./a", "/etc"), link(tar.TypeLink, "./b", "./a/shadow")},
		"a hard link through one deep": {root, dir("./a/"), link(tar.TypeSymlink, "./a/b", "/"), link(tar.TypeLink, "./c", "./a/b/etc/shadow")},
		"a hard link through another":  {root, link(tar.TypeSymlink, "./a", "../outside"), link(tar.TypeLink, "./b", "./a"), link(tar.TypeLink, "./c", "./b/x")},
		"a hard link through a third":  {root, link(tar.TypeSymlink, "./a", "/etc"), link(tar.TypeLink, "./b", "./a"), link(tar.TypeLink, "./c", "./b"), link(tar.TypeLink, "./d", "./c/shadow")},
		"a hard link to its directory": {root, dir("./a/"), link(tar.TypeLink, "./a/b", "./a")},
		"a character device":           {root, special(tar.TypeChar, "./null")},
		"a block device":               {root, special(tar.TypeBlock, "./sda")},
		"a contiguous file":            {root, {Header: tar.Header{Typeflag: tar.TypeCont, Name: "./a"}}},
		"a kind nobody knows":          {root, {Header: tar.Header{Typeflag: 'Z', Name: "./a"}}},
		"an owner too large":           {root, {Header: tar.Header{Typeflag: tar.TypeReg, Name: "./a", Uid: 1 << 32}}},
		"a negative group":             {root, {Header: tar.Header{Typeflag: tar.TypeReg, Name: "./a", Gid: -1}}},
		"an attribute of the kernel":   {root, with(file("./a"), map[string]string{"SCHILY.xattr.trusted.overlay.opaque": "y"})},
		"an access list":               {root, with(file("./a"), map[string]string{"SCHILY.xattr.system.posix_acl_access": "x"})},
		"a label":                      {root, with(file("./a"), map[string]string{"SCHILY.xattr.security.selinux": "x"})},
		"a record nobody knows":        {root, with(file("./a"), map[string]string{"VENDOR.x": "x"})},
	}
	archives := map[string][]byte{}
	for name, entries := range cases {
		archives[name] = archiveOf(t, entries...)
	}
	archives["a size no archive has"] = oversized(t)
	archives["no end"] = bytes.TrimRight(archiveOf(t, root, full("./a", strings.Repeat("x", 512))), "\x00")
	archives["bytes after its end"] = append(archiveOf(t, root), "more"...)
	archives["another archive after its end"] = append(archiveOf(t, root), archiveOf(t, root, file("./a"))...)
	archives["no tar at all"] = bytes.Repeat([]byte("rm -rf /\n"), 200)
	archives["a global header"] = replaceType(t, archiveOf(t, root, with(file("./a"), map[string]string{"SCHILY.xattr.user.a": "b"})), tar.TypeXHeader, tar.TypeXGlobalHeader)
	archives["a GNU sparse file"] = sparse(t, root, true)
	archives["a PAX sparse file"] = sparse(t, root, false)
	return archives
}

// deep is a path of more than 4,096 bytes, each of its directories there.
func deep(root entry) []entry {
	entries, name := []entry{root}, "."
	for len(name) <= maxPath {
		name += "/" + strings.Repeat("d", 200)
		entries = append(entries, dir(name+"/"))
	}
	return entries
}

// replaceType changes the type of the first header of kind from, and its checksum.
func replaceType(t *testing.T, archive []byte, from, to byte) []byte {
	t.Helper()
	for at := 0; at+512 <= len(archive); at += 512 {
		block := archive[at : at+512]
		if block[156] == from && string(block[257:262]) == "ustar" {
			block[156] = to
			checksum(block)
			return archive
		}
	}
	t.Fatal("no such header")
	return nil
}

func checksum(block []byte) {
	copy(block[148:156], "        ")
	sum := 0
	for _, b := range block {
		sum += int(b)
	}
	copy(block[148:156], fmt.Sprintf("%06o\x00 ", sum))
}

// sparse is an archive with a file of 1 TiB that holds one byte, in GNU's own way or in PAX's.
func sparse(t *testing.T, root entry, gnu bool) []byte {
	t.Helper()
	head := bytes.TrimSuffix(archiveOf(t, root), make([]byte, 1024))
	if !gnu {
		// Go's writer refuses the true names: three letters take their place afterwards.
		hole := archiveOf(t, with(full("./a", "x"), map[string]string{
			"XXX.sparse.major": "0", "XXX.sparse.minor": "1", "XXX.sparse.numblocks": "1", "XXX.sparse.map": "1099511627775,1", "XXX.sparse.size": "1099511627776",
		}))
		return append(head, bytes.ReplaceAll(hole, []byte("XXX.sparse."), []byte("GNU.sparse."))...)
	}
	block := make([]byte, 512)
	copy(block, "./a")
	copy(block[100:], "0000644\x000000000\x000000000\x0000000000001\x0000000000000\x00")
	block[156] = tar.TypeGNUSparse
	copy(block[257:], "ustar  \x00")
	copy(block[386:], "00000000000\x0000000000001\x00")
	copy(block[483:], "00000000001\x00")
	checksum(block)
	body := make([]byte, 512)
	body[0] = 'x'
	return append(append(append(head, block...), body...), make([]byte, 1024)...)
}

func TestAHostileArchiveIsRefused(t *testing.T) {
	for name, data := range hostile(t) {
		t.Run(name, func(t *testing.T) {
			out, err := unpack(data)
			if !errors.Is(err, ErrEntry) {
				t.Fatalf("restored: %v", err)
			}
			// Docker never sees an end, nor anything that was refused.
			if bytes.HasSuffix(out, make([]byte, 1024)) {
				t.Fatal("what came out has an end")
			}
			if _, err := pack(data); !errors.Is(err, ErrEntry) && !errors.Is(err, ErrCut) {
				t.Fatalf("kept as a backup: %v", err)
			}
		})
	}
}

// Docker ends an archive where a file was removed or cut while it read it, with no error.
func TestAnArchiveThatWasCutIsNotKept(t *testing.T) {
	whole := archiveOf(t, dir("./"), full("./a", strings.Repeat("a", 700)), full("./b", strings.Repeat("b", 512)))
	for at := range len(whole) - 1023 {
		if at > 0 && at%64 != 0 && at != len(whole)-1024 {
			continue
		}
		if _, err := pack(whole[:at]); !errors.Is(err, ErrCut) {
			t.Fatalf("cut at %d: %v", at, err)
		}
		if _, err := unpack(whole[:at]); !errors.Is(err, ErrEntry) {
			t.Fatalf("cut at %d, restored: %v", at, err)
		}
	}
}

func TestTheOtherSideFailureIsKept(t *testing.T) {
	broken := errors.New("broken")
	whole := archiveOf(t, dir("./"), full("./a", strings.Repeat("a", 100_000)))
	for name, copied := range map[string]func(io.Writer, io.Reader) error{
		"pack":   Pack,
		"unpack": func(w io.Writer, r io.Reader) error { return Unpack(w, r, "volume") },
	} {
		for at := 0; at <= len(whole)-1024; at += 4096 {
			if err := copied(io.Discard, io.MultiReader(bytes.NewReader(whole[:at]), iotest.ErrReader(broken))); !errors.Is(err, broken) || errors.Is(err, ErrEntry) || errors.Is(err, ErrCut) {
				t.Fatalf("%s, read until %d: %v", name, at, err)
			}
			if err := copied(&limited{left: at, err: broken}, bytes.NewReader(whole)); !errors.Is(err, broken) || errors.Is(err, ErrEntry) || errors.Is(err, ErrCut) {
				t.Fatalf("%s, written until %d: %v", name, at, err)
			}
		}
		// The end of an archive that is never proved whole is never written.
		out := &bytes.Buffer{}
		if err := copied(out, io.MultiReader(bytes.NewReader(whole), iotest.ErrReader(broken))); name == "unpack" && (!errors.Is(err, broken) || bytes.HasSuffix(out.Bytes(), make([]byte, 1024))) {
			t.Fatalf("%s: %v", name, err)
		}
	}
}

// What reads the archive may give its failure once, with the last bytes, then only say that it ended.
func TestAFailureSaidOnceIsKept(t *testing.T) {
	broken := errors.New("broken")
	whole := archiveOf(t, dir("./"), full("./a", "kept"))
	for name, copied := range map[string]func(io.Writer, io.Reader) error{
		"pack":   Pack,
		"unpack": func(w io.Writer, r io.Reader) error { return Unpack(w, r, "volume") },
	} {
		if err := copied(io.Discard, &once{data: whole, err: broken}); !errors.Is(err, broken) {
			t.Errorf("%s: %v", name, err)
		}
		// The end may come with the last bytes too: nothing is missing then.
		if err := copied(io.Discard, &once{data: whole, err: io.EOF}); err != nil {
			t.Errorf("%s, whole: %v", name, err)
		}
	}
}

// once gives err with the last of its data, then io.EOF.
type once struct {
	data []byte
	err  error
}

func (o *once) Read(p []byte) (int, error) {
	if len(o.data) == 0 {
		return 0, io.EOF
	}
	n := copy(p, o.data)
	if o.data = o.data[n:]; len(o.data) == 0 {
		return n, o.err
	}
	return n, nil
}

// limited takes left bytes, then fails.
type limited struct {
	left int
	err  error
}

func (l *limited) Write(p []byte) (int, error) {
	if l.left -= len(p); l.left < 0 {
		return 0, l.err
	}
	return len(p), nil
}

func TestEmpty(t *testing.T) {
	for name, c := range map[string]struct {
		data  []byte
		empty bool
		err   error
	}{
		"only its root": {archiveOf(t, dir("./")), true, nil},
		"a file":        {archiveOf(t, dir("./"), file("./a")), false, nil},
		"a directory":   {archiveOf(t, dir("./"), dir("./lost+found/")), false, nil},
		"cut":           {archiveOf(t, dir("./"))[:512], false, ErrCut},
		"nothing":       {nil, false, ErrCut},
		"not its root":  {archiveOf(t, file("./a")), false, ErrEntry},
		"not a tar":     {bytes.Repeat([]byte("x"), 1024), false, ErrEntry},
	} {
		if empty, err := Empty(bytes.NewReader(c.data)); empty != c.empty || !errors.Is(err, c.err) {
			t.Errorf("%s: %v, %v", name, empty, err)
		}
	}
	broken := errors.New("broken")
	if _, err := Empty(iotest.ErrReader(broken)); !errors.Is(err, broken) {
		t.Error(err)
	}
}

// scripted is an archive a fuzzer can write: one entry a line, its type, its name and what it links to.
// Bytes that were no tar would stop at the first checksum.
func scripted(script string) []byte {
	var out bytes.Buffer
	w := tar.NewWriter(&out)
	for line := range strings.Lines(script) {
		line = strings.TrimSuffix(line, "\n")
		if line == "" {
			continue
		}
		name, target, _ := strings.Cut(line[1:], ">")
		header := &tar.Header{Typeflag: line[0], Name: name, Linkname: target, Mode: 0o644, Format: tar.FormatPAX}
		if header.Typeflag == tar.TypeReg {
			header.Size = int64(len(target) % 1024)
		}
		if w.WriteHeader(header) == nil {
			_, _ = w.Write(make([]byte, header.Size))
		}
	}
	_ = w.Close()
	return out.Bytes()
}

// FuzzArchive walks archives nobody would make. What Unpack lets through stays under its directory, goes
// through no link, has no device, and is what Pack keeps.
func FuzzArchive(f *testing.F) {
	f.Add("5./\n0./a>xx\n2./b>/etc\n5./c/\n1./c/d>./a\n6./e")
	f.Add("5./\n2./a>/etc\n0./a/passwd\n1./b>./a/shadow")
	f.Add("5./\n5./a/\n0./a/../../b\n3./c")
	f.Add("5./\n2./a>../outside\n1./b>./a\n1./c>./b/x")
	f.Add("5./\n5./a/\n0./a.b\n0./a/b")
	f.Fuzz(func(t *testing.T, script string) {
		data := scripted(script)
		out, err := unpack(data)
		if err != nil {
			return
		}
		seen := map[string]byte{}
		for i, e := range entriesOf(t, out) {
			name := strings.TrimSuffix(e.Name, "/")
			if i == 0 && name != "volume" || i > 0 && !strings.HasPrefix(name, "volume/") || strings.Contains("/"+name+"/", "/../") || seen[name] != 0 {
				t.Fatalf("let through %q", e.Name)
			}
			for at := strings.LastIndexByte(name, '/'); at > 0; at = strings.LastIndexByte(name[:at], '/') {
				if seen[name[:at]] != tar.TypeDir {
					t.Fatalf("%q is not in a directory", e.Name)
				}
			}
			switch e.Typeflag {
			case tar.TypeReg, tar.TypeDir, tar.TypeSymlink, tar.TypeFifo:
			case tar.TypeLink:
				for at, b := range []byte(e.Linkname) {
					if b == '/' && seen[e.Linkname[:at]] == tar.TypeSymlink {
						t.Fatalf("a hard link through %q", e.Linkname[:at])
					}
				}
				if !before(e.Linkname, name) || !strings.HasPrefix(e.Linkname, "volume/") {
					t.Fatalf("a hard link to %q", e.Linkname)
				}
			default:
				t.Fatalf("let a %q through", e.Typeflag)
			}
			seen[name] = e.Typeflag
			if e.Typeflag == tar.TypeLink {
				seen[name] = seen[e.Linkname] // one file under two names
			}
		}
		kept, err := pack(data)
		if err != nil {
			t.Fatalf("restored, and not kept: %v", err)
		}
		again, err := unpack(kept)
		if err != nil || !bytes.Equal(again, out) {
			t.Fatalf("not the same once kept: %v", err)
		}
	})
}

func TestALargeVolumeKeepsLittleInMemory(t *testing.T) {
	body := make([]byte, 1<<20)
	_, _ = rand.Read(body)
	entries := make([]entry, 1, 65)
	entries[0] = dir("./")
	for i := range 64 {
		entries = append(entries, full(fmt.Sprintf("./%03d", i), string(body)))
	}
	data := archiveOf(t, entries...)
	allocated := testing.Benchmark(func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			if err := Pack(io.Discard, bytes.NewReader(data)); err != nil {
				b.Fatal(err)
			}
		}
	}).AllocedBytesPerOp()
	if allocated > 4<<20 {
		t.Fatalf("%d bytes for an archive of %d", allocated, len(data))
	}
}
