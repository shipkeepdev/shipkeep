// Package volumetar copies the tar of a volume, entry by entry (ADR 0038, sections 6 and 7). Docker
// makes one of a volume for a backup, and unpacks one into an empty volume for a restore. No program
// reads or writes either: each entry is read here, checked, and written again.
//
// Both ways have the same rules, so no backup is made that a restore would refuse. An archive is a walk
// through the volume, depth first, the names of each directory in order. Anything else never came from
// one: a path that leaves the volume or goes through a link, a name given twice, a device.
package volumetar

import (
	"archive/tar"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"math"
	"path"
	"path/filepath"
	"strings"
)

const (
	// maxPath and maxName are Linux's own limits.
	maxPath = 4096
	maxName = 255
	// attribute starts the name of an extended attribute, in the archive's extended headers.
	attribute = "SCHILY.xattr."
)

var (
	// ErrEntry is an entry that no restore writes, or bytes that are no tar.
	ErrEntry = errors.New("the archive holds what no volume may")
	// ErrCut is an archive that Docker ended early. It does so, without another word, when a file was removed
	// or cut short while it read it.
	ErrCut = errors.New("the archive stops before its end")
)

// Pack copies the archive Docker makes of a volume to archive, with every name from "./" on. Only
// what a restore brings back is kept: names of users are left out, numbers are what Linux checks.
func Pack(archive io.Writer, docker io.Reader) error { return copyEntries(archive, docker, "./") }

// Unpack copies a backup's archive to docker, with every name under directory. The end of it is only
// written once archive gave its own last byte: until then, archive may still prove to be worth nothing.
func Unpack(docker io.Writer, archive io.Reader, directory string) error {
	err := copyEntries(docker, archive, directory+"/")
	if errors.Is(err, ErrCut) {
		// The bytes are those that were sent: no volume was read while they were.
		return ErrEntry
	}
	return err
}

// Empty reports whether the archive Docker makes of a volume holds nothing but its root. It reads no
// further than the first thing it holds.
func Empty(docker io.Reader) (bool, error) {
	from := &source{r: docker}
	reader := tar.NewReader(from)
	header, err := reader.Next()
	if err != nil {
		return false, from.verdict()
	}
	if _, root := inside(header); !root {
		return false, ErrEntry
	}
	switch _, err = reader.Next(); {
	case err == nil:
		return false, nil
	case errors.Is(err, io.EOF) && !from.ended:
		return true, nil
	}
	return false, from.verdict()
}

func copyEntries(dst io.Writer, src io.Reader, root string) error {
	from, to := &source{r: src}, &sink{w: dst}
	reader, writer := tar.NewReader(from), tar.NewWriter(to)
	// verdict is why the copy stopped: what the other side said first.
	verdict := func() error {
		if to.failed != nil {
			return to.failed
		}
		return from.verdict()
	}
	var walked tree
	buffer := make([]byte, 64<<10)
	for {
		header, err := reader.Next()
		if errors.Is(err, io.EOF) && !from.ended {
			break // the two empty blocks of an end
		}
		if err != nil {
			return verdict()
		}
		entry, err := walked.admit(header, root)
		if err != nil {
			return err
		}
		if err := writer.WriteHeader(entry); err != nil {
			return verdict()
		}
		if _, err := io.CopyBuffer(writer, reader, buffer); err != nil { //nolint:gosec // an entry is no larger than what the archive brings: no sparse file is admitted
			return verdict()
		}
	}
	if len(walked.open) == 0 {
		return ErrEntry
	}
	// Nothing follows the end but the zeros some tools add.
	if _, err := io.CopyBuffer(zeros{}, from, buffer); err != nil {
		return from.verdict()
	}
	if err := writer.Close(); err != nil {
		return verdict()
	}
	return nil
}

// source remembers how what it reads ended.
type source struct {
	r io.Reader
	// later is what came with the last bytes it gave: an io.Reader need not say it twice.
	later  error
	ended  bool
	failed error
}

func (s *source) Read(p []byte) (int, error) {
	n, err := 0, s.later
	if err == nil {
		n, err = s.r.Read(p)
	}
	switch {
	case err == nil:
	case n > 0:
		s.later, err = err, nil
	case errors.Is(err, io.EOF):
		s.ended = true
	default:
		s.failed = fmt.Errorf("read the archive: %w", err)
	}
	return n, err
}

// verdict is why it could not be read on.
func (s *source) verdict() error {
	switch {
	case s.failed != nil:
		return s.failed
	case s.ended:
		return ErrCut
	}
	return ErrEntry
}

// sink remembers why what it writes to stopped.
type sink struct {
	w      io.Writer
	failed error
}

func (s *sink) Write(p []byte) (int, error) {
	n, err := s.w.Write(p)
	if err != nil {
		s.failed = fmt.Errorf("write the archive: %w", err)
	}
	return n, err //nolint:wrapcheck // verdict wraps it
}

// zeros takes nothing else.
type zeros struct{}

func (zeros) Write(p []byte) (int, error) {
	for at, b := range p {
		if b != 0 {
			return at, ErrEntry
		}
	}
	return len(p), nil
}

// tree follows the walk: the directories the next entry can be in, the root first. A name is admitted
// only after the one before it in its directory, so none comes twice, and only in a directory that the
// archive itself made.
type tree struct {
	open []directory
	// links are the symbolic links and their other names, by the start of their path's SHA-256: the one
	// thing that has to be remembered after the walk has left it.
	links map[[16]byte]struct{}
}

type directory struct{ path, last string }

// admit returns the entry to write for header, its name under root, or ErrEntry.
func (t *tree) admit(header *tar.Header, root string) (*tar.Header, error) {
	name, isRoot := inside(header)
	if isRoot == (len(t.open) > 0) || !isRoot && name == "" || !owned(header) {
		return nil, ErrEntry
	}
	attributes, err := attributesOf(header)
	if err != nil {
		return nil, err
	}
	entry := &tar.Header{
		Typeflag: header.Typeflag, Name: root + name, Mode: header.Mode & 0o7777, Uid: header.Uid, Gid: header.Gid,
		ModTime: header.ModTime, PAXRecords: attributes, Format: tar.FormatPAX,
	}
	if !isRoot && !t.enter(name) {
		return nil, ErrEntry
	}
	switch header.Typeflag {
	case tar.TypeReg:
		entry.Size = header.Size
	case tar.TypeFifo:
	case tar.TypeDir:
		t.open = append(t.open, directory{path: name})
		entry.Name = strings.TrimSuffix(entry.Name, "/") + "/"
	case tar.TypeSymlink:
		// Where it points is data: nothing here, nor in what unpacks it, ever follows it.
		if header.Linkname == "" || len(header.Linkname) > maxPath {
			return nil, ErrEntry
		}
		t.link(name)
		entry.Linkname = header.Linkname
	case tar.TypeLink:
		target, ok := local(header.Linkname)
		if !ok || !t.passed(target, name) {
			return nil, ErrEntry
		}
		if _, link := t.links[fingerprint(target)]; link {
			t.link(name) // the same symbolic link, under another name
		}
		entry.Linkname = root + target
	default:
		// A device would give what is mounted there the machine's memory or disks. The rest has no place
		// in a volume, or, like a sparse file, says it is larger than what it brings.
		return nil, ErrEntry
	}
	return entry, nil
}

// link remembers that name is a symbolic link.
func (t *tree) link(name string) {
	if t.links == nil {
		t.links = map[[16]byte]struct{}{}
	}
	t.links[fingerprint(name)] = struct{}{}
}

// enter moves the walk to name, and reports whether it can be there.
func (t *tree) enter(name string) bool {
	parent, base := "", name
	if at := strings.LastIndexByte(name, '/'); at >= 0 {
		parent, base = name[:at], name[at+1:]
	}
	for len(t.open) > 1 && t.open[len(t.open)-1].path != parent {
		t.open = t.open[:len(t.open)-1]
	}
	top := &t.open[len(t.open)-1]
	if top.path != parent || base <= top.last {
		return false
	}
	top.last = base
	return true
}

// passed reports whether the walk went by target before name, through directories alone. Docker itself
// refuses a target that is a directory, or is not there.
func (t *tree) passed(target, name string) bool {
	if !before(target, name) || strings.HasPrefix(name, target+"/") {
		return false
	}
	for at, b := range []byte(target) {
		if b == '/' {
			if _, link := t.links[fingerprint(target[:at])]; link {
				return false
			}
		}
	}
	return true
}

// before reports whether a walk meets a before b.
func before(a, b string) bool {
	for at := range min(len(a), len(b)) {
		if a[at] != b[at] {
			// A directory comes with all it holds, before the next name, whatever that name starts with.
			return a[at] == '/' || b[at] != '/' && a[at] < b[at]
		}
	}
	return len(a) < len(b)
}

func fingerprint(name string) [16]byte {
	sum := sha256.Sum256([]byte(name))
	return [16]byte(sum[:16])
}

// inside is the path of an entry in the volume, empty when it has none, and whether it is the volume
// itself.
func inside(header *tar.Header) (string, bool) {
	name := header.Name
	if header.Typeflag == tar.TypeDir {
		if name == "./" || name == "." {
			return "", true
		}
		name = strings.TrimSuffix(name, "/")
	}
	name, _ = local(name)
	return name, false
}

// local reads a path of the archive, which may start with "./". It has one spelling, stays inside, and
// each of its names fits in a directory.
func local(raw string) (string, bool) {
	name := strings.TrimPrefix(raw, "./")
	if name == "" || name == "." || len(name) > maxPath || !filepath.IsLocal(name) || path.Clean(name) != name {
		return "", false
	}
	for part := range strings.SplitSeq(name, "/") {
		if len(part) > maxName {
			return "", false
		}
	}
	return name, true
}

// owned reports whether Linux knows the entry's owner and group by their numbers.
func owned(header *tar.Header) bool {
	return header.Uid >= 0 && header.Gid >= 0 && uint64(header.Uid) < math.MaxUint32 && uint64(header.Gid) < math.MaxUint32
}

// attributesOf returns the extended attributes of an entry: the capabilities of a program, which Docker
// reads, and what users set themselves. The others belong to the kernel or to the machine's policy. Any
// other extended header is refused as well: a sparse file announces itself there.
func attributesOf(header *tar.Header) (map[string]string, error) {
	var kept map[string]string
	for key, value := range header.PAXRecords {
		switch key {
		case "path", "linkpath", "size", "uid", "gid", "uname", "gname", "mtime", "atime", "ctime":
			continue // read into the header
		}
		name, found := strings.CutPrefix(key, attribute)
		if !found || name != "security.capability" && !strings.HasPrefix(name, "user.") {
			return nil, ErrEntry
		}
		if kept == nil {
			kept = map[string]string{}
		}
		kept[key] = value
	}
	return kept, nil
}
